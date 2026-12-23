use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use reqwest::Client;
use serde_json::{Value, json};

use super::http::{client, request};

pub struct LinearClient(Client);

impl LinearClient {
    pub fn new() -> CoreResult<Self> {
        Ok(Self(client()?))
    }

    pub async fn graphql(&self, api_key: &str, query: &str, variables: Value) -> CoreResult<Value> {
        let result = request(
            self.0
                .post("https://api.linear.app/graphql")
                .header("Authorization", api_key)
                .json(&json!({"query": query, "variables": variables})),
        )
        .await?;
        if result["errors"]
            .as_array()
            .is_some_and(|errors| !errors.is_empty())
            || !result["data"].is_object()
        {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Linear GraphQL request failed",
            ));
        }
        Ok(result["data"].clone())
    }

    pub async fn identity(&self, api_key: &str) -> CoreResult<Value> {
        self.graphql(
            api_key,
            "query { viewer { id name displayName } organization { id name urlKey } }",
            json!({}),
        )
        .await
    }

    pub async fn comment(&self, api_key: &str, issue_id: &str, body: &str) -> CoreResult<Value> {
        let result = self
            .graphql(
                api_key,
                "mutation($input: CommentCreateInput!) {
            commentCreate(input: $input) { success comment { id url } }
        }",
                json!({"input": {"issueId": issue_id, "body": body}}),
            )
            .await?;
        if result["commentCreate"]["success"] != true {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Linear comment creation failed",
            ));
        }
        Ok(result["commentCreate"]["comment"].clone())
    }

    pub async fn changes(&self, api_key: &str, since: &str, users: &[String]) -> CoreResult<Value> {
        self.graphql(api_key, "query($since: DateTimeOrDuration!, $users: [ID!]!) {
            issues(first: 50, orderBy: updatedAt, filter: {updatedAt: {gt: $since}, assignee: {id: {in: $users}}}) {
                nodes { id identifier title url updatedAt assignee { id } } pageInfo { hasNextPage endCursor }
            }
            comments(first: 100, orderBy: createdAt, filter: {createdAt: {gt: $since}}) {
                nodes { id body url createdAt user { id } issue { id identifier } } pageInfo { hasNextPage endCursor }
            }
        }", json!({"since": since, "users": users})).await
    }
}
