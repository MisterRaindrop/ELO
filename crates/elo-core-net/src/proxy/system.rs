use elo_protocol::error::CoreResult;

use super::{ProxyEndpoint, ProxyRoutes, nonempty};

#[derive(Default)]
pub(super) struct SystemSettings {
    http: Option<String>,
    https: Option<String>,
    all: Option<String>,
    pub(super) pac: Option<String>,
    pub(super) bypass: String,
}

impl SystemSettings {
    pub(super) fn has_fixed_proxy(&self) -> bool {
        self.http.is_some() || self.https.is_some() || self.all.is_some()
    }

    pub(super) fn try_into_routes(self) -> CoreResult<ProxyRoutes> {
        let parse = |raw: Option<String>| {
            raw.map(|raw| {
                if raw.contains("://") {
                    ProxyEndpoint::parse(&raw)
                } else {
                    ProxyEndpoint::parse(&format!("http://{raw}"))
                }
            })
            .transpose()
        };
        let http = parse(self.http.or_else(|| self.all.clone()))?;
        let https = parse(self.https.or(self.all))?;
        if http.is_none() && https.is_none() {
            return Ok(ProxyRoutes::Direct);
        }
        Ok(ProxyRoutes::ByScheme { http, https })
    }
}

pub(super) fn environment(get: impl Fn(&str) -> Option<String>) -> (SystemSettings, String) {
    // An uppercase HTTP_PROXY in CGI can originate from an incoming Proxy header.
    let cgi = get("REQUEST_METHOD").is_some();
    let first = |keys: &[&str]| {
        keys.iter()
            .filter(|key| !cgi || **key != "HTTP_PROXY")
            .filter_map(|key| get(key))
            .find_map(|value| nonempty(Some(&value)).map(str::to_owned))
    };
    // Electron uses one fallback for both schemes, preferring HTTPS_PROXY and ALL_PROXY.
    let settings = SystemSettings {
        all: first(&[
            "HTTPS_PROXY",
            "https_proxy",
            "ALL_PROXY",
            "all_proxy",
            "HTTP_PROXY",
            "http_proxy",
        ]),
        ..SystemSettings::default()
    };
    (
        settings,
        first(&["NO_PROXY", "no_proxy"]).unwrap_or_default(),
    )
}

#[cfg(target_os = "macos")]
pub(super) fn read() -> SystemSettings {
    use std::process::Command;

    Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map_or_else(SystemSettings::default, |output| parse_macos(&output))
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos(output: &str) -> SystemSettings {
    // `scutil --proxy` indents the active settings inside the outer dictionary.
    let mut values = std::collections::BTreeMap::new();
    let mut exceptions = Vec::new();
    let mut in_exceptions = false;
    for line in output.lines() {
        if line.starts_with("  ") && !line.starts_with("   ") {
            in_exceptions = false;
            if let Some((key, value)) = line.trim().split_once(" : ") {
                in_exceptions = key == "ExceptionsList";
                values.insert(key, value);
            }
        } else if in_exceptions && let Some((_, value)) = line.trim().split_once(" : ") {
            exceptions.push(value);
        }
    }
    let endpoint = |enabled: &str, host: &str, port: &str, scheme: &str| {
        if values.get(enabled) != Some(&"1") {
            return None;
        }
        let host = values.get(host)?;
        let host = if host.parse::<std::net::Ipv6Addr>().is_ok() {
            format!("[{host}]")
        } else {
            host.to_string()
        };
        let port = values.get(port)?;
        Some(format!("{scheme}://{host}:{port}"))
    };
    if values.get("ExcludeSimpleHostnames") == Some(&"1") {
        exceptions.push("<local>");
    }
    SystemSettings {
        http: endpoint("HTTPEnable", "HTTPProxy", "HTTPPort", "http"),
        // This setting selects a proxy for HTTPS destinations. The proxy itself speaks HTTP.
        https: endpoint("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http"),
        all: endpoint("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5"),
        pac: (values.get("ProxyAutoConfigEnable") == Some(&"1"))
            .then(|| {
                values
                    .get("ProxyAutoConfigURLString")
                    .copied()
                    .map(str::to_owned)
            })
            .flatten(),
        bypass: exceptions.join(";"),
    }
}

#[cfg(windows)]
pub(super) fn read() -> SystemSettings {
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::process::Command;

    let Some(root) = std::env::var_os("SystemRoot") else {
        return SystemSettings::default();
    };
    Command::new(PathBuf::from(root).join("System32").join("reg.exe"))
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ])
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map_or_else(SystemSettings::default, |output| {
            parse_windows(&String::from_utf8_lossy(&output.stdout))
        })
}

#[cfg(any(windows, test))]
fn parse_windows(output: &str) -> SystemSettings {
    let mut settings = SystemSettings::default();
    let mut enabled = false;
    let mut servers = "";
    for line in output.lines() {
        let Some((key, data)) = line.trim().split_once(char::is_whitespace) else {
            continue;
        };
        let Some((_, value)) = data.trim_start().split_once(char::is_whitespace) else {
            continue;
        };
        let value = value.trim();
        match key {
            "ProxyEnable" => enabled = value == "0x1",
            "ProxyServer" => servers = value,
            "ProxyOverride" => settings.bypass = value.to_owned(),
            "AutoConfigURL" => settings.pac = nonempty(Some(value)).map(str::to_owned),
            _ => (),
        }
    }
    if enabled && !servers.is_empty() {
        if servers.contains('=')
            && !servers.starts_with("http://")
            && !servers.starts_with("https://")
        {
            for (kind, value) in servers.split(';').filter_map(|entry| entry.split_once('=')) {
                let value = value.trim();
                if value.is_empty() {
                    continue;
                }
                match kind.trim().to_ascii_lowercase().as_str() {
                    "http" => settings.http = Some(value.to_owned()),
                    "https" => settings.https = Some(value.to_owned()),
                    "socks" => {
                        settings.all = Some(if value.contains("://") {
                            value.to_owned()
                        } else {
                            format!("socks5://{value}")
                        })
                    }
                    _ => (),
                }
            }
        } else {
            settings.all = Some(servers.to_owned());
        }
    }
    settings
}

#[cfg(not(any(target_os = "macos", windows)))]
pub(super) fn read() -> SystemSettings {
    SystemSettings::default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_electron_environment_priority_for_both_schemes() {
        let (settings, bypass) = environment(|key| match key {
            "HTTP_PROXY" => Some("proxy.test:8080".into()),
            "HTTPS_PROXY" => Some("https://secure.test:8443".into()),
            "all_proxy" => Some("socks5h://all.test".into()),
            "NO_PROXY" => Some(".internal,10.0.0.0/8".into()),
            _ => None,
        });
        let ProxyRoutes::ByScheme {
            http: Some(http),
            https: Some(https),
        } = settings.try_into_routes().unwrap()
        else {
            panic!("expected both routes")
        };
        assert_eq!(http.url().as_str(), "https://secure.test:8443/");
        assert_eq!(https.url().as_str(), "https://secure.test:8443/");
        assert_eq!(bypass, ".internal,10.0.0.0/8");
    }

    #[test]
    fn reads_macos_proxy_settings() {
        let config = parse_macos(
            "<dictionary> {\n  ExceptionsList : <array> {\n    0 : *.internal\n    1 : 10.0.0.0/8\n  }\n  ExcludeSimpleHostnames : 1\n  HTTPEnable : 1\n  HTTPPort : 3128\n  HTTPProxy : proxy.test\n  HTTPSEnable : 0\n  HTTPSProxy : unused.test\n  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : https://pac.test/rules.pac\n}\n",
        );
        assert_eq!(config.http.as_deref(), Some("http://proxy.test:3128"));
        assert_eq!(config.https, None);
        assert_eq!(config.bypass, "*.internal;10.0.0.0/8;<local>");
        assert_eq!(config.pac.as_deref(), Some("https://pac.test/rules.pac"));
    }

    #[test]
    fn reads_windows_proxy_settings() {
        let config = parse_windows(
            "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    http=proxy.test:8080;https=secure.test:3128;socks=[::1]:1080\r\n    ProxyOverride    REG_SZ    *.internal;<local>\r\n    AutoConfigURL    REG_SZ    http://pac.test/file.pac\r\n",
        );
        assert_eq!(config.http.as_deref(), Some("proxy.test:8080"));
        assert_eq!(config.https.as_deref(), Some("secure.test:3128"));
        assert_eq!(config.all.as_deref(), Some("socks5://[::1]:1080"));
        assert_eq!(config.bypass, "*.internal;<local>");
        assert_eq!(config.pac.as_deref(), Some("http://pac.test/file.pac"));
    }
}
