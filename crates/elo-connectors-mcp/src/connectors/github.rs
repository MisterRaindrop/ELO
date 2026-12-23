use elo_protocol::error::CoreResult;
use reqwest::{Client, Method};
use serde_json::{Value, json};
use url::Url;

use super::http::{client, endpoint, request, validate_base, validate_repository};

pub struct GithubClient {
    http: Client,
    base: Url,
}

impl GithubClient {
    pub fn new(base: Url) -> CoreResult<Self> {
        validate_base(&base)?;
        Ok(Self {
            http: client()?,
            base,
        })
    }

    fn request(
        &self,
        token: &str,
        method: Method,
        path: &[&str],
    ) -> CoreResult<reqwest::RequestBuilder> {
        Ok(self
            .http
            .request(method, endpoint(&self.base, path)?)
            .bearer_auth(token)
            .header("Accept", "application/vnd.github+json"))
    }

    fn repo<'a>(&self, repository: &'a str, suffix: &[&'a str]) -> CoreResult<Vec<&'a str>> {
        let parts = validate_repository(repository, true)?;
        let mut path = vec!["repos", parts[0], parts[1]];
        path.extend_from_slice(suffix);
        Ok(path)
    }

    pub async fn identity(&self, token: &str) -> CoreResult<Value> {
        request(self.request(token, Method::GET, &["user"])?).await
    }

    pub async fn events(&self, token: &str, repository: &str, page: u32) -> CoreResult<Value> {
        let path = self.repo(repository, &["events"])?;
        request(
            self.request(token, Method::GET, &path)?
                .query(&[("page", page), ("per_page", 100)]),
        )
        .await
    }

    pub async fn pull_requests(
        &self,
        token: &str,
        repository: &str,
        page: u32,
    ) -> CoreResult<Value> {
        let path = self.repo(repository, &["pulls"])?;
        request(
            self.request(token, Method::GET, &path)?
                .query(&[("state", "open")])
                .query(&[("page", page), ("per_page", 100)]),
        )
        .await
    }

    pub async fn pull_request(
        &self,
        token: &str,
        repository: &str,
        number: u64,
    ) -> CoreResult<Value> {
        let number = number.to_string();
        let path = self.repo(repository, &["pulls", &number])?;
        request(self.request(token, Method::GET, &path)?).await
    }

    pub async fn comment(
        &self,
        token: &str,
        repository: &str,
        number: u64,
        body: &str,
    ) -> CoreResult<Value> {
        let number = number.to_string();
        let path = self.repo(repository, &["issues", &number, "comments"])?;
        request(
            self.request(token, Method::POST, &path)?
                .json(&json!({"body": body})),
        )
        .await
    }
}
