//! Independent reqwest connection pools for App and AI traffic.

use std::sync::{Arc, RwLock};
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use reqwest::{Client, Proxy, Url, redirect};

use crate::proxy::{DualProxyConfig, NetworkProxyConfig, PacResolver, ProxyPolicy};

#[derive(Clone)]
pub struct HttpClientOptions {
    pub connect_timeout: Duration,
    pub request_timeout: Option<Duration>,
    pub read_timeout: Option<Duration>,
    pub pac_resolver: Option<Arc<dyn PacResolver>>,
}

impl Default for HttpClientOptions {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(10),
            request_timeout: None,
            read_timeout: None,
            pac_resolver: None,
        }
    }
}

/// Two separate pools with no shared connection or proxy-auth state.
#[derive(Clone)]
pub struct DualHttpClientPool {
    options: HttpClientOptions,
    clients: Arc<RwLock<Clients>>,
}

struct Clients {
    app: Client,
    ai: Client,
}

impl DualHttpClientPool {
    pub fn new(config: DualProxyConfig) -> CoreResult<Self> {
        Self::with_options(config, HttpClientOptions::default())
    }

    pub fn with_options(config: DualProxyConfig, options: HttpClientOptions) -> CoreResult<Self> {
        let clients = Clients::build(&config, &options)?;
        Ok(Self {
            options,
            clients: Arc::new(RwLock::new(clients)),
        })
    }

    pub fn app_client(&self) -> Client {
        self.clients
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .app
            .clone()
    }

    pub fn ai_client(&self) -> Client {
        self.clients
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .ai
            .clone()
    }

    /// Build both clients before publishing either one. Fetch a fresh handle for new requests
    /// after reloading. Handles already handed to callers retain their previous policy.
    pub fn reload(&self, config: DualProxyConfig) -> CoreResult<()> {
        let clients = Clients::build(&config, &self.options)?;
        let mut current = self.clients.write().unwrap_or_else(|e| e.into_inner());
        *current = clients;
        Ok(())
    }
}

impl Clients {
    fn build(config: &DualProxyConfig, options: &HttpClientOptions) -> CoreResult<Self> {
        Ok(Self {
            app: build_client(&config.app_proxy, options, false)?,
            ai: build_client(&config.ai_proxy, options, true)?,
        })
    }
}

fn build_client(
    config: &NetworkProxyConfig,
    options: &HttpClientOptions,
    ai: bool,
) -> CoreResult<Client> {
    let policy = Arc::new(ProxyPolicy::new(config, options.pac_resolver.as_ref())?);
    let redirect_policy = Arc::clone(&policy);
    let default_redirect = redirect::Policy::default();
    let mut builder = Client::builder()
        .use_rustls_tls()
        .connect_timeout(options.connect_timeout)
        .pool_max_idle_per_host(if ai { 8 } else { 16 })
        .tcp_keepalive(Duration::from_secs(30))
        .no_proxy()
        .proxy(Proxy::custom(move |url| {
            policy.endpoint_for(url).map(|proxy| proxy.url().clone())
        }))
        .redirect(redirect::Policy::custom(move |attempt| {
            // Providers can use non-standard API-key headers. Never forward them.
            if ai {
                return attempt.stop();
            }
            if let Some(previous) = attempt.previous().last() {
                let next = attempt.url();
                if previous.origin() != next.origin()
                    && (uses_forward_proxy_auth(&redirect_policy, previous)
                        || uses_forward_proxy_auth(&redirect_policy, next))
                {
                    // Reqwest inserts forward proxy auth before its redirect layer. Return the
                    // redirect so the caller can issue a new request with the new route's auth.
                    return attempt.stop();
                }
            }
            default_redirect.redirect(attempt)
        }));
    if let Some(timeout) = options.request_timeout {
        builder = builder.timeout(timeout);
    }
    if let Some(timeout) = options
        .read_timeout
        .or_else(|| ai.then(|| Duration::from_secs(120)))
    {
        builder = builder.read_timeout(timeout);
    }
    builder.build().map_err(|_| {
        CoreError::new(
            ErrorCode::Unavailable,
            "Unable to build the HTTP client with native TLS roots",
        )
    })
}

fn uses_forward_proxy_auth(policy: &ProxyPolicy, origin: &Url) -> bool {
    origin.scheme() == "http"
        && policy
            .endpoint_for(origin)
            .is_some_and(|proxy| proxy.has_basic_auth())
}
