use crate::{Result, Wire};
use base64::{Engine, engine::general_purpose::STANDARD};
use ipnet::IpNet;
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use std::{env, net::IpAddr, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};
use url::Url;

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct ProxyConfig {
    #[serde(default, alias = "proxyUrl")]
    pub proxy_url: Option<String>,
    #[serde(default, alias = "proxyCandidates", alias = "proxies")]
    pub candidates: Vec<String>,
    #[serde(default, alias = "bypassSystemProxy")]
    pub bypass_system_proxy: bool,
    #[serde(default, alias = "noProxy")]
    pub no_proxy: Option<String>,
}

fn variable(name: &str) -> Option<String> {
    [name.to_lowercase(), name.to_owned()]
        .into_iter()
        .find_map(|key| env::var(key).ok().filter(|v| !v.is_empty()))
}

fn bypass(rules: &str, host: &str, port: u16) -> bool {
    rules.split(',').map(str::trim).any(|rule| {
        if rule == "*" {
            return true;
        }
        if let (Ok(net), Ok(ip)) = (rule.parse::<IpNet>(), host.parse::<IpAddr>()) {
            return net.contains(&ip);
        }
        let name = if rule.parse::<IpAddr>().is_ok() {
            rule
        } else if let Some((name, p)) = rule.rsplit_once(':') {
            if p.parse::<u16>().ok() != Some(port) {
                return false;
            }
            name
        } else {
            rule
        };
        let name = name
            .trim_matches(['[', ']'])
            .trim_start_matches("*.")
            .trim_start_matches('.')
            .to_ascii_lowercase();
        !name.is_empty() && (host == name || host.ends_with(&format!(".{name}")))
    })
}

#[derive(Clone)]
pub struct OutboundProxy {
    routes: Vec<Option<Url>>,
}

impl OutboundProxy {
    pub fn new(cfg: &ProxyConfig, host: &str, port: u16) -> Result<Self> {
        let no_proxy = cfg
            .no_proxy
            .clone()
            .or_else(|| variable("NO_PROXY"))
            .unwrap_or_default();
        if cfg.bypass_system_proxy || bypass(&no_proxy, host, port) {
            return Ok(Self { routes: vec![None] });
        }
        let mut options = cfg.candidates.clone();
        if options.is_empty() {
            let proxy = cfg
                .proxy_url
                .clone()
                .or_else(|| variable("HTTPS_PROXY"))
                .or_else(|| variable("ALL_PROXY"))
                .or_else(|| variable("HTTP_PROXY"));
            options.push(proxy.unwrap_or_else(|| "DIRECT".into()));
        }
        let mut routes = Vec::new();
        for candidate in options.iter().flat_map(|s| s.split(';')).map(str::trim) {
            if candidate.eq_ignore_ascii_case("DIRECT") {
                routes.push(None);
                continue;
            }
            let spec = match candidate.split_once(' ') {
                Some(("PROXY" | "HTTP", addr)) => format!("http://{addr}"),
                Some(("SOCKS5" | "SOCKS", addr)) => format!("socks5://{addr}"),
                _ => candidate.to_owned(),
            };
            let url = Url::parse(&spec).map_err(|_| "invalid proxy URL")?;
            if !matches!(url.scheme(), "http" | "socks5" | "socks5h") || url.host().is_none() {
                return Err("unsupported proxy, expected HTTP CONNECT or SOCKS5".into());
            }
            routes.push(Some(url));
        }
        Ok(Self { routes })
    }

    pub async fn connect(&self, host: &str, port: u16) -> Result<Wire> {
        let mut last = None;
        for route in &self.routes {
            match timeout(
                Duration::from_secs(8),
                connect_route(route.as_ref(), host, port),
            )
            .await
            {
                Ok(Ok(stream)) => return Ok(stream),
                Ok(Err(err)) => last = Some(err),
                Err(err) => last = Some(err.into()),
            }
        }
        Err(last.unwrap_or_else(|| "no proxy route".into()))
    }
}

pub fn hostname(url: &Url) -> &str {
    url.host_str().unwrap_or_default().trim_matches(['[', ']'])
}

async fn connect_route(route: Option<&Url>, host: &str, port: u16) -> Result<Wire> {
    let address = route
        .map(|p| (hostname(p), p.port_or_known_default().unwrap_or(1080)))
        .unwrap_or((host, port));
    let tcp = TcpStream::connect(address).await?;
    tcp.set_nodelay(true)?;
    let mut wire: Wire = Box::new(tcp);
    if let Some(url) = route {
        if url.scheme() == "http" {
            connect_http(&mut wire, url, host, port).await?;
        } else {
            socks(&mut wire, url, host, port).await?;
        }
    }
    Ok(wire)
}

fn credentials(url: &Url) -> Option<(Vec<u8>, Vec<u8>)> {
    if url.username().is_empty() && url.password().is_none() {
        return None;
    }
    Some((
        percent_decode_str(url.username()).collect(),
        percent_decode_str(url.password().unwrap_or_default()).collect(),
    ))
}

async fn connect_http(io: &mut Wire, url: &Url, host: &str, port: u16) -> Result<()> {
    let target = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let mut req = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
    if let Some((mut user, pass)) = credentials(url) {
        user.push(b':');
        user.extend(pass);
        req.push_str(&format!(
            "Proxy-Authorization: Basic {}\r\n",
            STANDARD.encode(user)
        ));
    }
    req.push_str("\r\n");
    io.write_all(req.as_bytes()).await?;
    // Do not consume the first bytes of the tunneled protocol.
    let mut headers = Vec::new();
    while !headers.ends_with(b"\r\n\r\n") {
        if headers.len() >= 16384 {
            return Err("oversized CONNECT response".into());
        }
        headers.push(io.read_u8().await?);
    }
    match std::str::from_utf8(&headers)?
        .lines()
        .next()
        .and_then(|line| line.split_ascii_whitespace().nth(1))
    {
        Some("200") => Ok(()),
        Some("407") => Err("HTTP proxy 407: Basic authentication required or rejected".into()),
        _ => Err("HTTP CONNECT refused".into()),
    }
}

async fn socks(io: &mut Wire, url: &Url, host: &str, port: u16) -> Result<()> {
    let auth = credentials(url);
    let method = if auth.is_some() { 2 } else { 0 };
    io.write_all(&[5, 1, method]).await?;
    let mut header = [0; 2];
    io.read_exact(&mut header).await?;
    if header != [5, method] {
        return Err("SOCKS5 authentication method refused".into());
    }
    if let Some((user, pass)) = auth {
        let mut buf = vec![1, user.len().try_into()?];
        buf.extend(user);
        buf.push(pass.len().try_into()?);
        buf.extend(pass);
        io.write_all(&buf).await?;
        io.read_exact(&mut header).await?;
        if header != [1, 0] {
            return Err("SOCKS5 credentials rejected".into());
        }
    }
    let mut dst = vec![5, 1, 0];
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => {
            dst.push(1);
            dst.extend(ip.octets());
        }
        Ok(IpAddr::V6(ip)) => {
            dst.push(4);
            dst.extend(ip.octets());
        }
        Err(_) => {
            dst.extend([3, host.len().try_into()?]);
            dst.extend(host.as_bytes());
        }
    }
    dst.extend(port.to_be_bytes());
    io.write_all(&dst).await?;
    let mut response = [0; 4];
    io.read_exact(&mut response).await?;
    if response[..3] != [5, 0, 0] {
        return Err("SOCKS5 CONNECT rejected".into());
    }
    let len = match response[3] {
        1 => 4,
        4 => 16,
        3 => io.read_u8().await? as usize,
        _ => return Err("invalid SOCKS5 response".into()),
    };
    io.read_exact(&mut vec![0; len + 2]).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    #[tokio::test]
    async fn http_basic_407_and_tunnel_boundary() {
        let url = Url::parse("http://user:p%40ss@proxy:8888").unwrap();
        for code in [407, 200] {
            let (io, mut peer) = duplex(1024);
            let mut client: Wire = Box::new(io);
            let (result, ()) = tokio::join!(
                connect_http(&mut client, &url, "relay.example", 443),
                async {
                    let mut data = Vec::new();
                    while !data.ends_with(b"\r\n\r\n") {
                        data.push(peer.read_u8().await.unwrap());
                    }
                    let text = String::from_utf8(data).unwrap();
                    assert!(text.starts_with("CONNECT relay.example:443 HTTP/1.1\r\n"));
                    assert!(text.contains("Proxy-Authorization: Basic dXNlcjpwQHNz\r\n"));
                    peer.write_all(format!("HTTP/1.1 {code} response\r\n\r\n!").as_bytes())
                        .await
                        .unwrap();
                }
            );
            if code == 407 {
                assert!(result.unwrap_err().to_string().contains("407"));
            } else {
                result.unwrap();
                assert_eq!(client.read_u8().await.unwrap(), b'!');
            }
        }
    }

    #[tokio::test]
    async fn socks5_remote_dns_with_password() {
        let url = Url::parse("socks5://a:b@proxy:1080").unwrap();
        let (io, mut peer) = duplex(1024);
        let mut client: Wire = Box::new(io);
        let (result, ()) = tokio::join!(socks(&mut client, &url, "no-dns.invalid", 443), async {
            let mut hello = [0; 3];
            peer.read_exact(&mut hello).await.unwrap();
            assert_eq!(hello, [5, 1, 2]);
            peer.write_all(&[5, 2]).await.unwrap();
            let mut auth = [0; 5];
            peer.read_exact(&mut auth).await.unwrap();
            assert_eq!(auth, [1, 1, b'a', 1, b'b']);
            peer.write_all(&[1, 0]).await.unwrap();
            let mut target = [0; 21];
            peer.read_exact(&mut target).await.unwrap();
            assert_eq!(&target, b"\x05\x01\x00\x03\x0eno-dns.invalid\x01\xbb");
            peer.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 1])
                .await
                .unwrap();
        });
        result.unwrap();
    }

    #[test]
    fn no_proxy_respects_domain_boundary_port_cidr_and_pac_order() {
        for (host, port, expected) in [
            ("relay.lan", 443, true),
            ("x.relay.lan", 443, true),
            ("notrelay.lan", 443, false),
            ("relay.lan", 80, false),
            ("127.2.3.4", 80, true),
            ("::1", 443, true),
        ] {
            assert_eq!(
                bypass(".relay.lan:443, 127.0.0.0/8, ::1", host, port),
                expected
            );
        }
        let cfg = ProxyConfig {
            candidates: vec!["PROXY proxy:3128; SOCKS5 socks:1080; DIRECT".into()],
            no_proxy: Some(String::new()),
            ..Default::default()
        };
        let proxy = OutboundProxy::new(&cfg, "relay.test", 443).unwrap();
        assert_eq!(proxy.routes.len(), 3);
        assert_eq!(proxy.routes[0].as_ref().unwrap().scheme(), "http");
        assert_eq!(proxy.routes[1].as_ref().unwrap().scheme(), "socks5");
        assert!(proxy.routes[2].is_none());
    }
}
