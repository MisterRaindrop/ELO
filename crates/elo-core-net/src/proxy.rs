//! Proxy settings, bypass rules, and a hook for host-provided PAC evaluation.
// Desktop proxy setting semantics are adapted from Orca (https://github.com/stablyai/orca),
// MIT License, Copyright (c) 2026 Lovecast Inc.

use std::net::IpAddr;
use std::sync::Arc;

use elo_protocol::error::{CoreError, CoreResult};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use url::{Host, Url};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProxyMode {
    #[serde(alias = "Direct")]
    Direct,
    #[default]
    #[serde(alias = "System")]
    System,
    #[serde(alias = "Manual")]
    Manual,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyCredentials {
    pub username: String,
    pub password: String,
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", from = "ProxySettings")]
pub struct NetworkProxyConfig {
    pub mode: ProxyMode,
    pub http_proxy_url: Option<String>,
    pub http_proxy_bypass_rules: Option<String>,
    pub credentials: Option<ProxyCredentials>,
    pub pac_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProxySettings {
    mode: Option<ProxyMode>,
    http_proxy_url: Option<String>,
    http_proxy_bypass_rules: Option<String>,
    credentials: Option<ProxyCredentials>,
    pac_url: Option<String>,
}

impl From<ProxySettings> for NetworkProxyConfig {
    fn from(settings: ProxySettings) -> Self {
        // Older Electron settings omit mode and select a fixed proxy with httpProxyUrl.
        let mode = settings.mode.unwrap_or_else(|| {
            if nonempty(settings.http_proxy_url.as_deref()).is_some()
                || nonempty(settings.pac_url.as_deref()).is_some()
            {
                ProxyMode::Manual
            } else {
                ProxyMode::System
            }
        });
        Self {
            mode,
            http_proxy_url: settings.http_proxy_url,
            http_proxy_bypass_rules: settings.http_proxy_bypass_rules,
            credentials: settings.credentials,
            pac_url: settings.pac_url,
        }
    }
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DualProxyConfig {
    pub app_proxy: NetworkProxyConfig,
    pub ai_proxy: NetworkProxyConfig,
}

/// A validated proxy endpoint. Any URL credentials are kept out of error messages.
#[derive(Clone, PartialEq, Eq)]
pub struct ProxyEndpoint(Url);

impl ProxyEndpoint {
    pub fn parse(raw: &str) -> CoreResult<Self> {
        let raw = checked_url_input(raw).ok_or_else(invalid_proxy_url)?;
        if !has_authority(raw) || raw.contains('\\') {
            return Err(invalid_proxy_url());
        }
        let mut url = Url::parse(raw).map_err(|_| invalid_proxy_url())?;
        if url.host_str().is_none() || url.port() == Some(0) {
            return Err(invalid_proxy_url());
        }
        match url.scheme() {
            "http" | "https" => (),
            "socks" | "socks4" | "socks5" | "socks5h" => {
                if !url.username().is_empty() || url.password().is_some() {
                    return Err(CoreError::invalid_argument(
                        "SOCKS proxies do not support configured Basic credentials",
                    ));
                }
                if url.scheme() == "socks" {
                    url.set_scheme("socks4").map_err(|_| invalid_proxy_url())?;
                }
                if url.port().is_none() {
                    url.set_port(Some(1080)).map_err(|_| invalid_proxy_url())?;
                }
                let host = Host::parse(url.host_str().ok_or_else(invalid_proxy_url)?)
                    .map_err(|_| invalid_proxy_url())?;
                url.set_host(Some(&host.to_string()))
                    .map_err(|_| invalid_proxy_url())?;
            }
            _ => {
                return Err(CoreError::invalid_argument(
                    "Unsupported proxy URL protocol",
                ));
            }
        }
        url.set_path("");
        url.set_query(None);
        url.set_fragment(None);
        // Normalize inline and explicit credentials to the same encoding for reqwest.
        if !url.username().is_empty() || url.password().is_some() {
            let username = decode_userinfo(url.username())?;
            let password = decode_userinfo(url.password().unwrap_or_default())?;
            set_basic_auth(&mut url, &username, &password)?;
        }
        Ok(Self(url))
    }

    fn with_credentials(mut self, credentials: &ProxyCredentials) -> CoreResult<Self> {
        if !matches!(self.0.scheme(), "http" | "https") {
            return Err(CoreError::invalid_argument(
                "SOCKS proxies do not support configured Basic credentials",
            ));
        }
        set_basic_auth(&mut self.0, &credentials.username, &credentials.password)?;
        Ok(self)
    }

    pub(crate) fn url(&self) -> &Url {
        &self.0
    }

    pub(crate) fn has_basic_auth(&self) -> bool {
        !self.0.username().is_empty() || self.0.password().is_some()
    }
}

fn decode_userinfo(value: &str) -> CoreResult<String> {
    percent_decode_str(value)
        .decode_utf8()
        .map(|decoded| decoded.into_owned())
        .map_err(|_| CoreError::invalid_argument("Proxy credentials must be UTF-8"))
}

fn set_basic_auth(url: &mut Url, username: &str, password: &str) -> CoreResult<()> {
    if username.contains(':')
        || username
            .chars()
            .chain(password.chars())
            .any(char::is_control)
    {
        return Err(CoreError::invalid_argument(
            "Invalid Basic proxy credentials",
        ));
    }
    // The URL setters escape separators, but preserve literal percent signs.
    url.set_username(&username.replace('%', "%25"))
        .map_err(|_| invalid_proxy_url())?;
    url.set_password(Some(&password.replace('%', "%25")))
        .map_err(|_| invalid_proxy_url())
}

fn checked_url_input(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    (!trimmed.is_empty()
        && trimmed.encode_utf16().count() <= 2048
        && !trimmed.chars().any(|c| c.is_whitespace() || c.is_control()))
    .then_some(trimmed)
}

fn has_authority(raw: &str) -> bool {
    raw.split_once("://").is_some_and(|(_, authority)| {
        !authority.is_empty() && !authority.starts_with(['/', '\\', '?', '#'])
    })
}

fn invalid_proxy_url() -> CoreError {
    CoreError::invalid_argument("Invalid proxy URL")
}

fn nonempty(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|value| !value.is_empty())
}

pub fn parse_pac_url(raw: &str) -> CoreResult<Url> {
    let invalid = || CoreError::invalid_argument("Invalid PAC URL");
    let raw = checked_url_input(raw)
        .filter(|raw| !raw.contains('\\'))
        .ok_or_else(invalid)?;
    let url = Url::parse(raw).map_err(|_| invalid())?;
    let usable = match url.scheme() {
        "http" | "https" => has_authority(raw) && url.host_str().is_some(),
        "file" => raw.starts_with("file://") && url.path().starts_with('/'),
        _ => false,
    };
    if !usable || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(url)
}

#[derive(Clone, PartialEq, Eq)]
pub enum PacRoute {
    Direct,
    Proxy(ProxyEndpoint),
}

/// Select the first supported PAC directive, preserving the position of DIRECT.
pub fn parse_pac_directive(directives: &str) -> CoreResult<PacRoute> {
    for directive in split_rules(directives) {
        if directive.eq_ignore_ascii_case("DIRECT") {
            return Ok(PacRoute::Direct);
        }
        let Some((kind, authority)) = directive.split_once(char::is_whitespace) else {
            continue;
        };
        let authority = authority.trim();
        if authority.contains(['/', '\\', '?', '#', '@']) {
            continue;
        }
        let scheme = match kind.to_ascii_uppercase().as_str() {
            "PROXY" | "HTTP" => "http",
            "HTTPS" => "https",
            "SOCKS" | "SOCKS4" => "socks4",
            "SOCKS5" => "socks5",
            "SOCKS5H" => "socks5h",
            _ => continue,
        };
        if let Ok(proxy) = ProxyEndpoint::parse(&format!("{scheme}://{authority}")) {
            return Ok(PacRoute::Proxy(proxy));
        }
    }
    Err(CoreError::invalid_argument("No supported PAC directive"))
}

/// Supplies preloaded PAC decisions. Reqwest supplies an origin URL (scheme, host, port).
/// Implementations should be fast and return the same decision for an origin until reload.
pub trait PacResolver: Send + Sync {
    fn resolve(&self, pac_url: &Url, origin: &Url) -> PacRoute;
}

impl<F> PacResolver for F
where
    F: Fn(&Url, &Url) -> PacRoute + Send + Sync,
{
    fn resolve(&self, pac_url: &Url, origin: &Url) -> PacRoute {
        self(pac_url, origin)
    }
}

#[derive(Default)]
pub struct ProxyBypass {
    rules: Vec<BypassRule>,
    skip_loopback: bool,
}

enum BypassRule {
    All,
    Local,
    Ip(IpAddr, u32),
    Suffix(String),
    Wildcard(String),
}

impl ProxyBypass {
    pub fn new(rules: &str) -> Self {
        let mut bypass = Self::default();
        bypass.extend(rules);
        bypass
    }

    fn extend(&mut self, rules: &str) {
        // Match Electron's bounds, including for multibyte input.
        let mut units = 0;
        let end = rules
            .char_indices()
            .find_map(|(i, ch)| {
                units += ch.len_utf16();
                (units > 4096).then_some(i)
            })
            .unwrap_or(rules.len());
        for rule in split_rules(&rules[..end]) {
            let rule = rule.to_ascii_lowercase();
            match rule.as_str() {
                "*" => self.rules.push(BypassRule::All),
                "<local>" => self.rules.push(BypassRule::Local),
                "<-loopback>" => self.skip_loopback = true,
                rule if rule.starts_with('<') => (),
                _ => {
                    if let Some(parsed) = parse_bypass_rule(rule) {
                        self.rules.push(parsed);
                    }
                }
            }
        }
    }

    pub fn matches(&self, url: &Url) -> bool {
        let (host, address) = match url.host() {
            Some(Host::Domain(host)) => (host.trim_end_matches('.'), None),
            Some(Host::Ipv4(ip)) => ("", Some(ip.into())),
            Some(Host::Ipv6(ip)) => ("", Some(ip.into())),
            None => return false,
        };
        if !self.skip_loopback
            && (host == "localhost"
                || host.ends_with(".localhost")
                || address.is_some_and(|ip: IpAddr| ip.to_canonical().is_loopback()))
        {
            return true;
        }
        self.rules.iter().any(|rule| match rule {
            BypassRule::All => true,
            BypassRule::Local => address.is_none() && !host.contains('.'),
            BypassRule::Ip(network, prefix) => {
                address.is_some_and(|ip| in_network(ip, *network, *prefix))
            }
            BypassRule::Suffix(suffix) => {
                address.is_none()
                    && (host == suffix
                        || host
                            .strip_suffix(suffix)
                            .is_some_and(|prefix| prefix.ends_with('.')))
            }
            BypassRule::Wildcard(pattern) => {
                let host = address.map_or_else(|| host.to_owned(), |ip| ip.to_string());
                glob_matches(pattern.as_bytes(), host.as_bytes())
            }
        })
    }
}

fn split_rules(rules: &str) -> impl Iterator<Item = &str> {
    rules
        .split([';', ',', '\n'])
        .map(str::trim)
        .filter(|rule| !rule.is_empty())
}

fn parse_bypass_rule(rule: String) -> Option<BypassRule> {
    let (host, prefix) = rule
        .split_once('/')
        .map_or((rule.as_str(), None), |(ip, prefix)| (ip, Some(prefix)));
    let host = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    if let Ok(ip) = host.parse::<IpAddr>() {
        let width = if ip.is_ipv4() { 32 } else { 128 };
        let prefix = prefix.map_or(Some(width), |p| p.parse::<u32>().ok())?;
        return (prefix <= width).then_some(BypassRule::Ip(ip, prefix));
    }
    if prefix.is_some() {
        return None;
    }
    let host = host.trim_end_matches('.');
    if let Some(suffix) = host.strip_prefix("*.").filter(|tail| !tail.contains('*')) {
        return Host::parse(suffix)
            .ok()
            .map(|suffix| BypassRule::Wildcard(format!("*.{suffix}")));
    }
    if host.contains('*') {
        return Some(BypassRule::Wildcard(host.to_owned()));
    }
    Host::parse(host.trim_start_matches('.'))
        .ok()
        .map(|suffix| BypassRule::Suffix(suffix.to_string()))
}

fn in_network(ip: IpAddr, network: IpAddr, prefix: u32) -> bool {
    match (ip, network) {
        (IpAddr::V4(ip), IpAddr::V4(network)) => {
            (ip.to_bits() ^ network.to_bits()).leading_zeros() >= prefix
        }
        (IpAddr::V6(ip), IpAddr::V6(network)) => {
            (ip.to_bits() ^ network.to_bits()).leading_zeros() >= prefix
        }
        (IpAddr::V6(ip), IpAddr::V4(network)) => ip
            .to_ipv4_mapped()
            .is_some_and(|ip| (ip.to_bits() ^ network.to_bits()).leading_zeros() >= prefix),
        _ => false,
    }
}

fn glob_matches(pattern: &[u8], mut host: &[u8]) -> bool {
    let mut parts = pattern.split(|b| *b == b'*');
    let first = parts.next().unwrap_or_default();
    let Some(last) = parts.next_back() else {
        return host == first;
    };
    let Some(middle) = host
        .strip_prefix(first)
        .and_then(|rest| rest.strip_suffix(last))
    else {
        return false;
    };
    host = middle;
    for part in parts.filter(|part| !part.is_empty()) {
        let Some(start) = host.windows(part.len()).position(|window| window == part) else {
            return false;
        };
        host = &host[start + part.len()..];
    }
    true
}

pub(crate) struct ProxyPolicy {
    bypass: ProxyBypass,
    routes: ProxyRoutes,
}

enum ProxyRoutes {
    Direct,
    Fixed(ProxyEndpoint),
    ByScheme {
        http: Option<ProxyEndpoint>,
        https: Option<ProxyEndpoint>,
    },
    Pac(Url, Arc<dyn PacResolver>),
}

impl ProxyPolicy {
    pub(crate) fn new(
        config: &NetworkProxyConfig,
        pac_resolver: Option<&Arc<dyn PacResolver>>,
    ) -> CoreResult<Self> {
        let mut bypass = ProxyBypass::new(
            config
                .http_proxy_bypass_rules
                .as_deref()
                .unwrap_or_default(),
        );
        let routes = match config.mode {
            ProxyMode::Direct => ProxyRoutes::Direct,
            ProxyMode::Manual => {
                let fixed = nonempty(config.http_proxy_url.as_deref());
                let pac = nonempty(config.pac_url.as_deref());
                match (fixed, pac) {
                    (Some(fixed), None) => {
                        let endpoint = ProxyEndpoint::parse(fixed)?;
                        ProxyRoutes::Fixed(match &config.credentials {
                            Some(credentials) => endpoint.with_credentials(credentials)?,
                            None => endpoint,
                        })
                    }
                    (None, Some(pac)) if config.credentials.is_none() => {
                        pac_routes(pac, pac_resolver)?
                    }
                    _ => {
                        return Err(CoreError::invalid_argument(
                            "Manual mode requires one fixed proxy or one PAC URL",
                        ));
                    }
                }
            }
            ProxyMode::System => {
                let system = system::read();
                bypass.extend(&system.bypass);
                if let Some(pac) = system.pac.as_deref() {
                    pac_routes(pac, pac_resolver)?
                } else if system.has_fixed_proxy() {
                    system.try_into_routes()?
                } else {
                    let (environment, no_proxy) =
                        system::environment(|key| std::env::var(key).ok());
                    bypass.extend(&no_proxy);
                    environment.try_into_routes()?
                }
            }
        };
        Ok(Self { bypass, routes })
    }

    pub(crate) fn endpoint_for(&self, origin: &Url) -> Option<ProxyEndpoint> {
        if self.bypass.matches(origin) {
            return None;
        }
        match &self.routes {
            ProxyRoutes::Direct => None,
            ProxyRoutes::Fixed(proxy) => Some(proxy.clone()),
            ProxyRoutes::ByScheme { http, https } => match origin.scheme() {
                "http" => http.clone(),
                "https" => https.clone(),
                _ => None,
            },
            ProxyRoutes::Pac(url, resolver) => {
                let origin = Url::parse(&origin.origin().ascii_serialization()).ok()?;
                match resolver.resolve(url, &origin) {
                    PacRoute::Direct => None,
                    PacRoute::Proxy(proxy) => Some(proxy),
                }
            }
        }
    }
}

fn pac_routes(raw: &str, resolver: Option<&Arc<dyn PacResolver>>) -> CoreResult<ProxyRoutes> {
    let url = parse_pac_url(raw)?;
    let resolver =
        resolver.ok_or_else(|| CoreError::invalid_argument("PAC URL requires a PAC resolver"))?;
    Ok(ProxyRoutes::Pac(url, Arc::clone(resolver)))
}

mod system;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_policy_keeps_auth_on_its_endpoint_and_respects_bypass() {
        let config = NetworkProxyConfig {
            mode: ProxyMode::Manual,
            http_proxy_url: Some("https://old:old@proxy.test:8443/path".into()),
            http_proxy_bypass_rules: Some(".internal.test".into()),
            credentials: Some(ProxyCredentials {
                username: "app@work".into(),
                password: "word%20 space".into(),
            }),
            ..NetworkProxyConfig::default()
        };
        let proxy = ProxyPolicy::new(&config, None).unwrap();
        let endpoint = proxy
            .endpoint_for(&Url::parse("http://example.test/").unwrap())
            .unwrap();
        assert_eq!(
            endpoint.url().as_str(),
            "https://app%40work:word%2520%20space@proxy.test:8443/"
        );
        assert!(endpoint.has_basic_auth());
        for url in ["https://service.internal.test", "http://localhost"] {
            assert!(proxy.endpoint_for(&Url::parse(url).unwrap()).is_none());
        }
        let direct = ProxyPolicy::new(
            &NetworkProxyConfig {
                mode: ProxyMode::Direct,
                ..config
            },
            None,
        )
        .unwrap();
        assert!(
            direct
                .endpoint_for(&Url::parse("http://example.test").unwrap())
                .is_none()
        );
    }
}
