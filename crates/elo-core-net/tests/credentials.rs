use std::collections::VecDeque;
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use elo_core_net::credentials::{
    FileSecretStore, InMemorySecretStore, MacosSecurityCliStore, SecretEncryption,
    SecurityCommandExecutor, SecurityCommandOutput, format_reference, parse_reference,
};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::CredentialStoreApi;

const REFERENCE: &str = "keychain://com.moshihub.credentials/agent%3Aopenai%3Aapi-key";

#[derive(Debug, PartialEq, Eq)]
struct Invocation {
    program: String,
    args: Vec<String>,
    stdin: Option<Vec<u8>>,
}

#[derive(Default)]
struct FakeSecurity {
    invocations: Mutex<Vec<Invocation>>,
    responses: Mutex<VecDeque<SecurityCommandOutput>>,
}

impl FakeSecurity {
    fn returns(&self, code: i32, stdout: &str, stderr: &str) {
        self.responses
            .lock()
            .unwrap()
            .push_back(SecurityCommandOutput {
                exit_code: Some(code),
                stdout: stdout.as_bytes().to_vec(),
                stderr: stderr.as_bytes().to_vec(),
            });
    }

    fn store(self: &Arc<Self>) -> MacosSecurityCliStore {
        MacosSecurityCliStore::with_executor(self.clone(), Duration::from_secs(2))
    }
}

#[async_trait]
impl SecurityCommandExecutor for FakeSecurity {
    async fn execute(
        &self,
        program: &str,
        args: &[&str],
        stdin: Option<&[u8]>,
    ) -> io::Result<SecurityCommandOutput> {
        self.invocations.lock().unwrap().push(Invocation {
            program: program.to_owned(),
            args: args.iter().map(|arg| (*arg).to_owned()).collect(),
            stdin: stdin.map(<[u8]>::to_vec),
        });
        Ok(self
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected security invocation"))
    }
}

#[test]
fn reference_codec_matches_encode_uri_component() {
    let service = "ELO /#服務!~*'().-_";
    let account = "agent:openai+api/key?%";
    let reference = format_reference(service, account).unwrap();
    assert_eq!(
        reference,
        "keychain://ELO%20%2F%23%E6%9C%8D%E5%8B%99!~*'().-_/agent%3Aopenai%2Bapi%2Fkey%3F%25"
    );
    let parsed = parse_reference(&reference).unwrap();
    assert_eq!(parsed.service, service);
    assert_eq!(parsed.account, account);
    let legacy = parse_reference("keychain://MixedCase/a/b+c?literal#tag%2f").unwrap();
    assert_eq!(legacy.service, "MixedCase");
    assert_eq!(legacy.account, "a/b+c?literal#tag/");
    assert_eq!(
        parse_reference("keychain://a/%250a").unwrap().account,
        "%0a"
    );
}

#[test]
fn rejects_invalid_references_on_both_sides_of_codec() {
    for reference in [
        "",
        "KEYCHAIN://a/b",
        "keychain://a",
        "keychain:///b",
        "keychain://a/",
        "keychain://s\0/b",
        "keychain://a/b\n",
        "keychain://a/b\r",
        "keychain://a%0A/b",
        "keychain://a/b%00",
        "keychain://a/b%0d",
        "keychain://a/b%",
        "keychain://a/b%A",
        "keychain://a/b%xx",
        "keychain://a/b%FF",
        "keychain://a/%ED%A0%80",
    ] {
        assert_eq!(
            parse_reference(reference).err().unwrap().code,
            ErrorCode::InvalidArgument,
            "{reference:?}"
        );
    }
    for value in ["", "\0", "\r", "\n"] {
        assert_eq!(
            format_reference(value, "account").unwrap_err().code,
            ErrorCode::InvalidArgument
        );
        assert_eq!(
            format_reference("service", value).unwrap_err().code,
            ErrorCode::InvalidArgument
        );
    }
}

#[tokio::test]
async fn long_key_uses_hex_over_stdin_and_reads_plain_or_hex_output() {
    let executor = Arc::new(FakeSecurity::default());
    let store = executor.store();
    let key = format!("sk-proj-{}", "A1b2C3d4E5f6G7h8".repeat(10));
    assert_eq!(key.len(), 168);
    executor.returns(0, "", "");
    executor.returns(0, &format!("{key}\n"), "");
    executor.returns(0, &format!("{}\n", hex::encode(&key)), "");
    executor.returns(0, "", &format!("password: \"{key}\"\n"));
    store.set_secret(REFERENCE, &key).await.unwrap();
    assert_eq!(
        store.get_secret(REFERENCE).await.unwrap().as_deref(),
        Some(key.as_str())
    );
    assert_eq!(
        store.get_secret(REFERENCE).await.unwrap().as_deref(),
        Some(key.as_str())
    );

    let calls = executor.invocations.lock().unwrap();
    let stdin = format!(
        "add-generic-password -U -a \"agent:openai:api-key\" -s \"com.moshihub.credentials\" -X {}\n",
        hex::encode(&key)
    );
    assert_eq!(
        calls[0],
        Invocation {
            program: "/usr/bin/security".into(),
            args: vec!["-i".into()],
            stdin: Some(stdin.into_bytes())
        }
    );
    let find = [
        "find-generic-password",
        "-a",
        "agent:openai:api-key",
        "-s",
        "com.moshihub.credentials",
        "-w",
    ];
    assert_eq!(calls[1].args, find);
    assert_eq!(calls[2].args, find);
    assert_eq!(calls[3].args.last().map(String::as_str), Some("-g"));
    assert!(calls[1..].iter().all(|call| call.stdin.is_none()));
}

#[tokio::test]
async fn security_decodes_utf8_hex_and_preserves_literal_hex() {
    let executor = Arc::new(FakeSecurity::default());
    let store = executor.store();
    executor.returns(0, "636166c3a9\n", "");
    executor.returns(0, "", "password: 0x636166C3A9  \"caf\\303\\251\"\n");
    executor.returns(0, "c3a9\n", "");
    executor.returns(0, "", "password: \"c3a9\"\n");
    assert_eq!(
        store.get_secret(REFERENCE).await.unwrap().as_deref(),
        Some("café")
    );
    assert_eq!(
        store.get_secret(REFERENCE).await.unwrap().as_deref(),
        Some("c3a9")
    );
}

#[tokio::test]
async fn security_escapes_args_and_enforces_the_byte_boundary() {
    let executor = Arc::new(FakeSecurity::default());
    let store = executor.store();
    executor.returns(0, "", "");
    let reference = format_reference("svc \"x\"\\", "帳\\ \"a\"").unwrap();
    store.set_secret(&reference, "test").await.unwrap();
    let expected = concat!(
        r#"add-generic-password -U -a "帳\\ \"a\"" -s "svc \"x\"\\" -X 74657374"#,
        "\n"
    );
    assert_eq!(
        executor.invocations.lock().unwrap()[0].stdin.as_deref(),
        Some(expected.as_bytes())
    );

    let template = "add-generic-password -U -a \"\" -s \"s\" -X 78\n";
    let account_at_limit = format!("é{}", "a".repeat(4096 - template.len() - "é".len()));
    let reference = format_reference("s", &account_at_limit).unwrap();
    assert_eq!(
        store.set_secret(&reference, "x").await.unwrap_err().code,
        ErrorCode::InvalidArgument
    );
    executor.returns(0, "", "");
    let reference = format_reference("s", &account_at_limit[..account_at_limit.len() - 1]).unwrap();
    store.set_secret(&reference, "x").await.unwrap();
    let calls = executor.invocations.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].stdin.as_ref().unwrap().len(), 4095);
}

#[tokio::test]
async fn validates_secrets_before_spawning_security() {
    let executor = Arc::new(FakeSecurity::default());
    let store = executor.store();
    for secret in ["", "embedded\0nul", "line\nline", "line\rline"] {
        assert_eq!(
            store.set_secret(REFERENCE, secret).await.unwrap_err().code,
            ErrorCode::InvalidArgument
        );
    }
    assert!(
        store
            .set_secret("keychain://service/account%0Aextra", "secret")
            .await
            .is_err()
    );
    assert!(executor.invocations.lock().unwrap().is_empty());
}

#[tokio::test]
async fn handles_missing_and_timed_out_keychain_commands() {
    let executor = Arc::new(FakeSecurity::default());
    let store = executor.store();
    executor.returns(44, "", "");
    executor.returns(44, "", "");
    executor.returns(124, "", "secret that should not be exposed");
    assert_eq!(store.get_secret(REFERENCE).await.unwrap(), None);
    store.delete_secret(REFERENCE).await.unwrap();
    let error = store
        .set_secret(REFERENCE, "test secret")
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Timeout);
    assert!(error.retryable);
    assert!(!error.message.contains("secret"));
    assert_eq!(
        executor.invocations.lock().unwrap()[1].args,
        [
            "delete-generic-password",
            "-a",
            "agent:openai:api-key",
            "-s",
            "com.moshihub.credentials"
        ]
    );
}

struct StalledSecurity;

#[async_trait]
impl SecurityCommandExecutor for StalledSecurity {
    async fn execute(
        &self,
        _: &str,
        _: &[&str],
        _: Option<&[u8]>,
    ) -> io::Result<SecurityCommandOutput> {
        std::future::pending().await
    }
}

#[tokio::test]
async fn keychain_deadline_covers_stalled_executor() {
    let store =
        MacosSecurityCliStore::with_executor(Arc::new(StalledSecurity), Duration::from_millis(10));
    assert_eq!(
        store.get_secret(REFERENCE).await.unwrap_err().code,
        ErrorCode::Timeout
    );
}

struct TestEncryption;

impl SecretEncryption for TestEncryption {
    fn encrypt(&self, secret: &str) -> CoreResult<String> {
        Ok(hex::encode(secret))
    }

    fn decrypt(&self, ciphertext: &str) -> CoreResult<String> {
        hex::decode(ciphertext)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .ok_or_else(|| CoreError::internal("Test ciphertext is invalid"))
    }
}

struct LockedEncryption;

impl SecretEncryption for LockedEncryption {
    fn encrypt(&self, secret: &str) -> CoreResult<String> {
        Err(CoreError::new(ErrorCode::Unavailable, secret))
    }

    fn decrypt(&self, _: &str) -> CoreResult<String> {
        Err(CoreError::new(ErrorCode::Unavailable, "provider locked"))
    }
}

#[tokio::test]
async fn file_store_requires_encryption_before_writing() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("credentials.json");
    let store = FileSecretStore::new(&path, Arc::new(LockedEncryption));
    let error = store
        .set_secret(REFERENCE, "sample test password")
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Unavailable);
    assert!(!error.message.contains("sample test password"));
    assert!(!path.exists());
}

#[tokio::test]
async fn file_store_keeps_legacy_json_shape_and_survives_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("encrypted-credentials.json");
    std::fs::write(
        &path,
        r#"{"[\"com.moshihub.credentials\",\"agent:openai:api-key\"]":"6c6567616379"}"#,
    )
    .unwrap();
    let store = FileSecretStore::for_profile(directory.path(), Arc::new(TestEncryption));
    assert_eq!(
        store.get_secret(REFERENCE).await.unwrap().as_deref(),
        Some("legacy")
    );
    store.set_secret(REFERENCE, "new password").await.unwrap();
    let reopened = FileSecretStore::new(&path, Arc::new(TestEncryption));
    assert_eq!(
        reopened.get_secret(REFERENCE).await.unwrap().as_deref(),
        Some("new password")
    );
    let contents = std::fs::read_to_string(&path).unwrap();
    let entries: serde_json::Value = serde_json::from_str(&contents).unwrap();
    assert_eq!(
        entries[r#"["com.moshihub.credentials","agent:openai:api-key"]"#],
        hex::encode("new password")
    );
    assert!(!contents.contains("new password"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    store.delete_secret(REFERENCE).await.unwrap();
    store.delete_secret(REFERENCE).await.unwrap();
    assert_eq!(reopened.get_secret(REFERENCE).await.unwrap(), None);
}

#[tokio::test]
async fn file_store_keeps_concurrent_writes_and_preserves_corrupt_input() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("credentials.json");
    let app = FileSecretStore::new(&path, Arc::new(TestEncryption));
    let ai = FileSecretStore::new(&path, Arc::new(TestEncryption));
    let (a, b) = tokio::join!(
        app.set_secret("keychain://s/app", "app-secret"),
        ai.set_secret("keychain://s/ai", "ai-secret")
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(
        app.get_secret("keychain://s/app").await.unwrap().as_deref(),
        Some("app-secret")
    );
    assert_eq!(
        app.get_secret("keychain://s/ai").await.unwrap().as_deref(),
        Some("ai-secret")
    );
    std::fs::write(&path, "[]").unwrap();
    assert_eq!(
        app.set_secret(REFERENCE, "secret").await.unwrap_err().code,
        ErrorCode::ProtocolError
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "[]");
}

#[tokio::test]
async fn memory_store_uses_decoded_keys() {
    let store = InMemorySecretStore::new();
    store
        .set_secret("keychain://s/a%2Fb", "secret")
        .await
        .unwrap();
    assert_eq!(
        store
            .get_secret("keychain://s/a/b")
            .await
            .unwrap()
            .as_deref(),
        Some("secret")
    );
    assert!(
        store
            .set_secret("keychain://s/a", "secret\n")
            .await
            .is_err()
    );
    store.delete_secret("keychain://s/a/b").await.unwrap();
    assert_eq!(store.get_secret("keychain://s/a%2Fb").await.unwrap(), None);
}
