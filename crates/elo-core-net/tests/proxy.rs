use std::sync::{Arc, Mutex};
use std::time::Duration;

use elo_core_net::proxy::{
    DualProxyConfig, NetworkProxyConfig, PacRoute, ProxyBypass, ProxyCredentials, ProxyEndpoint,
    ProxyMode, parse_pac_directive, parse_pac_url,
};
use elo_core_net::{DualHttpClientPool, HttpClientOptions};
use elo_protocol::error::ErrorCode;
use reqwest::{StatusCode, Url};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn manual(proxy_url: impl Into<String>) -> NetworkProxyConfig {
    NetworkProxyConfig {
        mode: ProxyMode::Manual,
        http_proxy_url: Some(proxy_url.into()),
        ..NetworkProxyConfig::default()
    }
}

fn pac(pac_url: &str) -> NetworkProxyConfig {
    NetworkProxyConfig {
        mode: ProxyMode::Manual,
        pac_url: Some(pac_url.into()),
        ..NetworkProxyConfig::default()
    }
}

#[test]
fn legacy_electron_settings_are_accepted() {
    let settings: DualProxyConfig = serde_json::from_str(r#"{
      "appProxy":{"httpProxyUrl":"http://proxy.test:8080","httpProxyBypassRules":"*.internal;127.0.0.1"},
      "aiProxy":{"mode":"Direct","httpProxyUrl":null}
    }"#).unwrap();
    assert_eq!(settings.app_proxy.mode, ProxyMode::Manual);
    assert_eq!(
        settings.app_proxy.http_proxy_url.as_deref(),
        Some("http://proxy.test:8080")
    );
    assert_eq!(
        settings.app_proxy.http_proxy_bypass_rules.as_deref(),
        Some("*.internal;127.0.0.1")
    );
    assert_eq!(settings.ai_proxy.mode, ProxyMode::Direct);
    assert_eq!(
        serde_json::to_value(settings).unwrap()["aiProxy"]["mode"],
        "direct"
    );
    let unset: NetworkProxyConfig = serde_json::from_str(r#"{"httpProxyUrl":null}"#).unwrap();
    assert_eq!(unset.mode, ProxyMode::System);
}

#[test]
fn proxy_validation_accepts_supported_types_and_redacts_errors() {
    for url in [
        "http://proxy.test",
        "https://user:p%40ss@proxy.test:8443",
        "socks://proxy.test",
        "socks4://proxy.test",
        "socks5://[::1]:1080",
        "socks5h://proxy.test",
    ] {
        assert!(ProxyEndpoint::parse(url).is_ok(), "{url}");
    }
    for url in [
        "missing-scheme.test:80",
        "http:///no-host",
        "http://",
        "http://proxy.test:99999",
        "http://sp ace.test",
        "file:///tmp/p",
        "socks5://user:private@proxy.test",
        "https://user%3Asecret:private@proxy.test",
    ] {
        let error = ProxyEndpoint::parse(url).err().unwrap();
        assert_eq!(error.code, ErrorCode::InvalidArgument, "{url}");
        assert!(!error.to_string().contains("private"));
    }
    assert!(ProxyEndpoint::parse(&format!("http://{}", "a".repeat(2048))).is_err());
    let failed_pool = DualHttpClientPool::new(DualProxyConfig {
        app_proxy: manual(""),
        ai_proxy: manual("http://proxy.test"),
    });
    assert_eq!(failed_pool.err().unwrap().code, ErrorCode::InvalidArgument);
}

#[test]
fn bypass_matches_ip_networks_dns_boundaries_wildcards_and_loopback() {
    let bypass = ProxyBypass::new(
        "192.168.0.0/24;[2001:db8::]/32, 203.0.113.5\n[fd00::7], *.apps.test;api-*.corp.test;.internal.test,<local>",
    );
    for url in [
        "https://192.168.0.255/",
        "https://[::ffff:192.168.0.7]/",
        "https://[2001:db8:abcd::10]/",
        "http://203.0.113.5",
        "http://[fd00::7]",
        "http://docs.apps.test",
        "http://api-02.corp.test",
        "http://Internal.TEST./",
        "http://docs.internal.test",
        "http://intranet",
        "http://127.8.9.10",
        "http://[::1]",
        "http://[::ffff:127.0.0.1]",
        "http://work.localhost",
    ] {
        assert!(bypass.matches(&Url::parse(url).unwrap()), "{url}");
    }
    for url in [
        "https://192.168.1.1/",
        "https://[2001:db9::1]/",
        "https://[fd00::8]/",
        "https://apps.test/",
        "http://docs.xapps.test",
        "http://api-02.corp.test.example",
        "http://notinternal.test",
        "http://example.test",
    ] {
        assert!(!bypass.matches(&Url::parse(url).unwrap()), "{url}");
    }
    let loopback = Url::parse("http://127.0.0.1").unwrap();
    assert!(!ProxyBypass::new("<-loopback>").matches(&loopback));
    assert!(ProxyBypass::new("<anything>;*").matches(&Url::parse("http://external.test").unwrap()));
}

#[test]
fn parses_pac_urls_and_ordered_directives() {
    assert_eq!(
        parse_pac_url("https://proxy.test/route.pac?profile=app")
            .unwrap()
            .host_str(),
        Some("proxy.test")
    );
    assert!(parse_pac_url("file:///private/tmp/route.pac").is_ok());
    assert!(parse_pac_url("ftp://proxy.test/route.pac").is_err());
    assert!(parse_pac_url("https:proxy.test/route.pac").is_err());
    assert!(parse_pac_url("https://user:private@proxy.test/route.pac").is_err());
    assert!(matches!(
        parse_pac_directive("DIRECT; PROXY proxy.test:8080").unwrap(),
        PacRoute::Direct
    ));
    assert!(matches!(
        parse_pac_directive("UNKNOWN; SOCKS5 [::1]:1080; DIRECT").unwrap(),
        PacRoute::Proxy(_)
    ));
    assert!(matches!(
        parse_pac_directive("PROXY proxy.test/invalid; DIRECT").unwrap(),
        PacRoute::Direct
    ));
    assert!(parse_pac_directive("UNSUPPORTED proxy.test").is_err());
    let no_resolver = DualHttpClientPool::new(DualProxyConfig {
        app_proxy: pac("https://proxy.test/route.pac"),
        ai_proxy: manual("http://proxy.test"),
    });
    assert_eq!(no_resolver.err().unwrap().code, ErrorCode::InvalidArgument);
}

#[tokio::test]
async fn app_and_ai_use_separate_pac_routes_and_reload_atomically() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let resolver = {
        let seen = seen.clone();
        Arc::new(move |pac: &Url, target: &Url| {
            seen.lock()
                .unwrap()
                .push((pac.path().to_owned(), target.as_str().to_owned()));
            parse_pac_directive("PROXY 127.0.0.1:1").unwrap()
        })
    };
    let pool = DualHttpClientPool::with_options(
        DualProxyConfig {
            app_proxy: pac("https://proxy.test/app.pac"),
            ai_proxy: pac("https://proxy.test/ai.pac"),
        },
        HttpClientOptions {
            pac_resolver: Some(resolver),
            ..test_timeouts()
        },
    )
    .unwrap();
    let target = "http://example.test/path?private=ignored";
    let previous_app = pool.app_client();
    for (client, expected) in [
        (previous_app.clone(), "/app.pac"),
        (pool.ai_client(), "/ai.pac"),
    ] {
        let _ = client.get(target).send().await;
        assert_pac_queries(&seen, expected);
    }
    assert!(
        pool.reload(DualProxyConfig {
            app_proxy: pac("https://proxy.test/new-app.pac"),
            ai_proxy: manual("invalid-proxy"),
        })
        .is_err()
    );
    let _ = pool.app_client().get(target).send().await;
    assert_pac_queries(&seen, "/app.pac");
    pool.reload(DualProxyConfig {
        app_proxy: pac("https://proxy.test/new-app.pac"),
        ai_proxy: pac("https://proxy.test/new-ai.pac"),
    })
    .unwrap();
    for (client, expected) in [
        (pool.app_client(), "/new-app.pac"),
        (pool.ai_client(), "/new-ai.pac"),
        (previous_app, "/app.pac"),
    ] {
        let _ = client.get(target).send().await;
        assert_pac_queries(&seen, expected);
    }
}

fn assert_pac_queries(seen: &Mutex<Vec<(String, String)>>, expected: &str) {
    let mut seen = seen.lock().unwrap();
    assert!(!seen.is_empty());
    assert!(
        seen.drain(..)
            .all(|(pac, target)| pac == expected && target == "http://example.test/")
    );
}

fn test_timeouts() -> HttpClientOptions {
    HttpClientOptions {
        connect_timeout: Duration::from_secs(1),
        request_timeout: Some(Duration::from_secs(2)),
        ..HttpClientOptions::default()
    }
}

// Some offline build sandboxes prohibit even loopback sockets. The policy tests
// above still exercise client construction, PAC selection, and reload there.
async fn loopback_listener() -> Option<TcpListener> {
    match TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await {
        Ok(listener) => Some(listener),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            eprintln!("Loopback sockets unavailable: {error}");
            None
        }
        Err(error) => panic!("bind loopback listener: {error}"),
    }
}

async fn read_http_request(stream: &mut TcpStream) -> String {
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        request.push(stream.read_u8().await.unwrap());
        assert!(request.len() < 8192);
    }
    String::from_utf8(request).unwrap()
}

async fn reply_http(listener: TcpListener, response: &'static [u8]) -> String {
    let (mut stream, _) = listener.accept().await.unwrap();
    let request = read_http_request(&mut stream).await;
    stream.write_all(response).await.unwrap();
    request
}

#[tokio::test]
async fn wire_requests_keep_app_and_ai_proxy_credentials_and_direct_requests_separate() {
    let Some(app) = loopback_listener().await else {
        return;
    };
    let ai = loopback_listener().await.unwrap();
    let direct = loopback_listener().await.unwrap();
    let mut app_config = manual(format!("http://{}", app.local_addr().unwrap()));
    app_config.credentials = Some(ProxyCredentials {
        username: "app".into(),
        password: "one%20".into(),
    });
    let pool = DualHttpClientPool::with_options(
        DualProxyConfig {
            app_proxy: app_config,
            ai_proxy: manual(format!("http://bob:two@{}", ai.local_addr().unwrap())),
        },
        test_timeouts(),
    )
    .unwrap();
    let direct_url = format!("http://{}/bypassed", direct.local_addr().unwrap());

    let ok = b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let app_request = tokio::spawn(reply_http(app, ok));
    let ai_request = tokio::spawn(reply_http(ai, ok));
    let direct_request = tokio::spawn(reply_http(direct, ok));
    let app_client = pool.app_client();
    let ai_client = pool.ai_client();
    let (app, ai, direct) = tokio::join!(
        app_client.get("http://example.test/app").send(),
        ai_client.get("http://example.test/ai").send(),
        app_client.get(direct_url).send(),
    );
    for response in [app, ai, direct] {
        assert_eq!(response.unwrap().status(), StatusCode::OK);
    }
    let app_request = app_request.await.unwrap();
    let ai_request = ai_request.await.unwrap();
    let direct_request = direct_request.await.unwrap();
    assert!(app_request.starts_with("GET http://example.test/app "));
    assert!(app_request.contains("proxy-authorization: Basic YXBwOm9uZSUyMA==\r\n"));
    assert!(ai_request.starts_with("GET http://example.test/ai "));
    assert!(ai_request.contains("proxy-authorization: Basic Ym9iOnR3bw==\r\n"));
    assert!(direct_request.starts_with("GET /bypassed "));
    assert!(!direct_request.contains("proxy-authorization:"));
}

#[tokio::test]
async fn wire_requests_authenticate_https_connect() {
    let Some(proxy) = loopback_listener().await else {
        return;
    };
    let pool = DualHttpClientPool::with_options(
        DualProxyConfig {
            app_proxy: manual(format!("http://app:one@{}", proxy.local_addr().unwrap())),
            ai_proxy: NetworkProxyConfig {
                mode: ProxyMode::Direct,
                ..NetworkProxyConfig::default()
            },
        },
        test_timeouts(),
    )
    .unwrap();
    let connect = tokio::spawn(reply_http(proxy, b"HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
    assert!(
        pool.app_client()
            .get("https://example.test/")
            .send()
            .await
            .is_err()
    );
    let request = tokio::time::timeout(Duration::from_secs(2), connect)
        .await
        .unwrap()
        .unwrap();
    assert!(request.starts_with("CONNECT example.test:443 "));
    assert!(
        request
            .to_ascii_lowercase()
            .contains("proxy-authorization: basic yxbwom9uzq==\r\n")
    );
}

#[tokio::test]
async fn wire_requests_use_socks5_with_remote_dns() {
    let Some(proxy) = loopback_listener().await else {
        return;
    };
    let pool = DualHttpClientPool::with_options(
        DualProxyConfig {
            app_proxy: manual(format!("socks5h://{}", proxy.local_addr().unwrap())),
            ai_proxy: NetworkProxyConfig {
                mode: ProxyMode::Direct,
                ..NetworkProxyConfig::default()
            },
        },
        test_timeouts(),
    )
    .unwrap();
    let proxy = tokio::spawn(async move {
        let (mut client, _) = proxy.accept().await.unwrap();
        let mut greeting = [0; 3];
        client.read_exact(&mut greeting).await.unwrap();
        assert_eq!(greeting, [5, 1, 0]);
        client.write_all(&[5, 0]).await.unwrap();
        let mut connect = [0; 5];
        client.read_exact(&mut connect).await.unwrap();
        assert_eq!(connect, [5, 1, 0, 3, 12]);
        let mut domain_and_port = [0; 14];
        client.read_exact(&mut domain_and_port).await.unwrap();
        assert_eq!(&domain_and_port, b"example.test\x00\x50");
        client
            .write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 80])
            .await
            .unwrap();
        let request = read_http_request(&mut client).await;
        assert!(request.starts_with("GET /through-socks "));
        client
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
    });
    let response = pool
        .app_client()
        .get("http://example.test/through-socks")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    proxy.await.unwrap();
}

#[tokio::test]
async fn two_ai_handles_reuse_one_connection_without_following_redirects() {
    let Some(listener) = loopback_listener().await else {
        return;
    };
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let direct = NetworkProxyConfig {
        mode: ProxyMode::Direct,
        ..Default::default()
    };
    let pool = DualHttpClientPool::with_options(
        DualProxyConfig {
            app_proxy: direct.clone(),
            ai_proxy: direct,
        },
        test_timeouts(),
    )
    .unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_http_request(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
        read_http_request(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 302 Found\r\nLocation: /private\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
    });
    assert_eq!(
        pool.ai_client().get(&url).send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        pool.clone()
            .ai_client()
            .get(&url)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FOUND
    );
    server.await.unwrap();
}
