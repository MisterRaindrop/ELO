use elo_protocol::error::CoreResult;
use reqwest::{Client, Method};
use serde_json::{Value, json};
use url::Url;

use super::http::{client, endpoint, request, validate_base, validate_repository};

pub struct GitlabClient {
    http: Client,
    base: Url,
}

impl GitlabClient {
    /// Supply the instance's API root, including /api/v4.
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
            .header("PRIVATE-TOKEN", token))
    }

    fn project<'a>(&self, repo: &'a str, suffix: &[&'a str]) -> CoreResult<Vec<&'a str>> {
        validate_repository(repo, false)?;
        let mut path = vec!["projects", repo];
        path.extend_from_slice(suffix);
        Ok(path)
    }

    pub async fn identity(&self, token: &str) -> CoreResult<Value> {
        request(self.request(token, Method::GET, &["user"])?).await
    }

    pub async fn events(&self, token: &str, repository: &str, page: u32) -> CoreResult<Value> {
        let path = self.project(repository, &["events"])?;
        request(
            self.request(token, Method::GET, &path)?
                .query(&[("page", page), ("per_page", 100)]),
        )
        .await
    }

    pub async fn merge_requests(
        &self,
        token: &str,
        repository: &str,
        page: u32,
    ) -> CoreResult<Value> {
        let path = self.project(repository, &["merge_requests"])?;
        request(
            self.request(token, Method::GET, &path)?
                .query(&[("state", "opened")])
                .query(&[("page", page), ("per_page", 100)]),
        )
        .await
    }

    pub async fn merge_request(
        &self,
        token: &str,
        repository: &str,
        number: u64,
    ) -> CoreResult<Value> {
        let number = number.to_string();
        let path = self.project(repository, &["merge_requests", &number])?;
        request(self.request(token, Method::GET, &path)?).await
    }

    pub async fn note(
        &self,
        token: &str,
        repository: &str,
        number: u64,
        body: &str,
    ) -> CoreResult<Value> {
        let number = number.to_string();
        let path = self.project(repository, &["merge_requests", &number, "notes"])?;
        request(
            self.request(token, Method::POST, &path)?
                .json(&json!({"body": body})),
        )
        .await
    }
}
