use std::path::Path;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::process::Command;

use super::*;
use crate::runner::{
    CommandRequest, HostKind, HostStore, RemoteCommandRunner, configure_ssh, local_host,
};

const HOST_ID: &str = "host_ABcd1234efgh5678";
const SOCKET: &str = "/tmp/Moshi Hub/uplink.sock";

fn host() -> HostRecord {
    let mut host = local_host();
    host.id = "dev".into();
    host.kind = HostKind::Ssh;
    host.hostname = Some("dev.example".into());
    host.username = Some("alice".into());
    host.port = Some(2222);
    host
}

fn lease_json() -> Value {
    json!({
        "profile":"production", "localHostId":"dev", "leaseId":"lease7",
        "bindingId":"binding", "bindingRevision":7, "route":"uplink",
        "generation":3, "helperEpoch":3, "disableMosh":true,
        "sshPrefixArgs":[
            "-o", format!("ProxyCommand='/Moshi Hub/elo-uplink' proxy --socket '{SOCKET}' --host '{HOST_ID}' --deadline-ms 30000"),
            "-o", "StrictHostKeyChecking=yes",
            "-o", "ControlPath=/tmp/123456abcdef",
            "-o", "ConnectTimeout=30"
        ],
        "controlPath":"/tmp/123456abcdef", "connectDeadlineMs":30000,
        "sshEnvOverrides":{"SHELL":"/bin/sh"}
    })
}

fn request() -> CommandRequest {
    CommandRequest {
        host_id: "dev".into(),
        executable: "codex".into(),
        args: vec!["--version".into()],
        cwd: None,
        env: BTreeMap::new(),
        stdin: None,
        timeout_ms: Some(5000),
    }
}

struct FixedRoute(Option<Value>);

#[async_trait]
impl UplinkRouteResolver for FixedRoute {
    async fn resolve_uplink_lease(&self, _: &HostRecord) -> CoreResult<Option<UplinkLease>> {
        Ok(self.0.clone().map(|v| serde_json::from_value(v).unwrap()))
    }
}

#[tokio::test]
async fn direct_args_and_control_path_are_identical_for_absent_resolver_missing_socket_and_direct()
{
    let dir = tempfile::tempdir().unwrap();
    let host = host();
    let mut runner =
        RemoteCommandRunner::new(Arc::new(HostStore::new(dir.path().join("hosts.json"))))
            .with_ssh_executable("/bin/echo");
    let path = runner.control_path(&host, None).unwrap();
    assert!(path.to_str().unwrap().ends_with("-%C"));
    let expected = format!(
        "-T -o BatchMode=yes -o ConnectTimeout=10 -o ConnectionAttempts=1 -o StrictHostKeyChecking=accept-new -o NumberOfPasswordPrompts=1 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ControlMaster=auto -o ControlPersist=300 -o ControlPath={} -p 2222 -- alice@dev.example 'codex' '--version'\n",
        path.display()
    );
    let missing = UplinkRouteClient::new(dir.path().join("missing.sock"), dir.path());
    for resolver in [
        None,
        Some(Arc::new(missing) as Arc<dyn UplinkRouteResolver>),
        Some(Arc::new(FixedRoute(None))),
    ] {
        runner.route_resolver = resolver;
        let result = runner.run_ssh(&host, None, request(), None).await.unwrap();
        assert_eq!(result.stdout, expected.as_bytes());
    }
}

#[tokio::test]
async fn lease_prefix_and_environment_precede_all_existing_options() {
    let dir = tempfile::tempdir().unwrap();
    let runner = RemoteCommandRunner::new(Arc::new(HostStore::new(dir.path().join("hosts.json"))))
        .with_uplink_route_resolver(Arc::new(FixedRoute(Some(lease_json()))))
        .with_ssh_executable("/bin/echo");
    let host = host();
    let lease = runner.route(&host).await.unwrap().unwrap();
    let direct = runner.control_path(&host, None).unwrap();
    let mut setup = Command::new("ssh");
    configure_ssh(&mut setup, &host, true, Some(&direct), Some(&lease), None);
    let setup = setup.as_std();
    assert!(
        setup
            .get_envs()
            .any(|(key, value)| key == "SHELL" && value == Some("/bin/sh".as_ref()))
    );
    assert!(setup.get_args().any(|arg| arg == "-fN"));
    assert_eq!(setup.get_args().last().unwrap(), "alice@dev.example");
    let output = runner.run_ssh(&host, None, request(), None).await.unwrap();
    let args = String::from_utf8(output.stdout).unwrap();
    assert!(args.starts_with(&format!(
        "{} -T -o BatchMode=yes -o ConnectTimeout=10 ",
        lease.ssh_prefix_args.join(" ")
    )));
    assert!(args.contains("StrictHostKeyChecking=accept-new"));
    assert!(args.contains(&format!("ControlPath={}", direct.display())));
    assert!(args.ends_with("-- alice@dev.example 'codex' '--version'\n"));
    assert!(!args.contains("-fN"));
}

#[test]
fn rejects_invalid_host_ids_and_inconsistent_ssh_options() {
    let template: UplinkLease = serde_json::from_value(lease_json()).unwrap();
    for id in [
        format!("host_{}", "a".repeat(15)),
        format!("host_{}", "b".repeat(49)),
        "host_abcdefghijklmno_".into(),
        "host_ABcd1234efgh5678' extra".into(),
        "dev".into(),
    ] {
        let mut lease: UplinkLease = serde_json::from_value(lease_json()).unwrap();
        lease.ssh_prefix_args[1] = template.ssh_prefix_args[1].replace(HOST_ID, &id);
        assert!(lease.validate(&host()).is_err());
    }
    for (idx, bad) in [
        (3, "StrictHostKeyChecking=no"),
        (5, "ControlPath=other"),
        (7, "ConnectTimeout=10"),
    ] {
        let mut lease: UplinkLease = serde_json::from_value(lease_json()).unwrap();
        lease.ssh_prefix_args[idx] = bad.into();
        assert!(lease.validate(&host()).is_err());
    }
    let mut lease = template;
    lease.uplink_host_id = Some("host_1234567890ABCDEF".into());
    assert!(lease.validate(&host()).is_err());
}

async fn rpc(client: &UplinkRouteClient, reply: Value) -> (CoreResult<Option<UplinkLease>>, Value) {
    let (stream, server) = UnixStream::pair().unwrap();
    let host = host();
    let respond = async {
        let mut server = BufReader::new(server);
        let mut request = String::new();
        server.read_line(&mut request).await.unwrap();
        assert!(request.ends_with('\n'));
        server
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        serde_json::from_str(&request).unwrap()
    };
    tokio::join!(client.resolve_stream(stream, &host), respond)
}

fn write_binding(dir: &Path) {
    let snapshot = json!({"bindings":[{
        "localHostId":"dev", "bindingId":"binding", "bindingRevision":7, "uplinkHostId":HOST_ID,
        "boundTarget":{"address":"DEV.example", "username":"alice", "sshPort":2222}
    }]});
    std::fs::write(dir.join("host-uplinks.json"), snapshot.to_string()).unwrap();
}

#[tokio::test]
async fn uds_contract_pins_revision_and_epoch_and_handles_direct() {
    let dir = tempfile::tempdir().unwrap();
    write_binding(dir.path());
    let client = UplinkRouteClient::new(SOCKET, dir.path());
    let response = json!({"id":1,"ok":true,"helperEpoch":3,"result":lease_json()});
    let (result, req) = rpc(&client, response.clone()).await;
    assert_eq!(
        req,
        json!({"id":1,"method":"resolve_uplink_lease","params":{"localHostId":"dev","bindingRevision":7,"deadlineMs":30000}})
    );
    result.unwrap().unwrap().validate(&host()).unwrap();
    let (result, req) = rpc(
        &client,
        json!({"id":1,"ok":true,"helperEpoch":3,"result":{"route":"direct"}}),
    )
    .await;
    assert!(result.unwrap().is_none());
    assert_eq!(req["helperEpoch"], 3);
    let mut stale = response.clone();
    stale["result"]["bindingRevision"] = json!(6);
    assert!(rpc(&client, stale).await.0.is_err());
    let mut restarted = response;
    restarted["helperEpoch"] = json!(4);
    assert!(rpc(&client, restarted).await.0.is_err());
    let (result, req) = rpc(
        &client,
        json!({"id":1,"ok":false,"helperEpoch":4,"error":"CredentialLocked"}),
    )
    .await;
    assert_eq!(req["helperEpoch"], 4);
    assert!(result.is_err());
}

#[tokio::test]
async fn a_changed_target_is_rejected_before_requesting_a_lease() {
    let dir = tempfile::tempdir().unwrap();
    write_binding(dir.path());
    let client = UplinkRouteClient::new(SOCKET, dir.path());
    let mut edited = host();
    edited.port = Some(22);
    let (stream, _server) = UnixStream::pair().unwrap();
    let error = client.resolve_stream(stream, &edited).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
}

#[test]
fn exit_targets_only_the_original_direct_control_path() {
    let dir = tempfile::tempdir().unwrap();
    let runner = RemoteCommandRunner::new(Arc::new(HostStore::new(dir.path().join("hosts.json"))))
        .with_uplink_route_resolver(Arc::new(FixedRoute(Some(lease_json()))));
    let host = host();
    let path = runner.control_path(&host, Some("ref")).unwrap();
    let exit = runner.direct_master_exit(&host, Some("ref")).unwrap();
    let args = exit.as_std().get_args().collect::<Vec<_>>();
    assert_eq!(
        args,
        [
            "-S",
            path.to_str().unwrap(),
            "-O",
            "exit",
            "-p",
            "2222",
            "--",
            "alice@dev.example"
        ]
    );
}

#[tokio::test]
async fn rpc_rejects_unterminated_and_oversized_frames() {
    let dir = tempfile::tempdir().unwrap();
    let client = UplinkRouteClient::new(SOCKET, dir.path());
    let host = host();
    let direct = json!({"id":1,"ok":true,"helperEpoch":3,"result":{"route":"direct"}});
    for invalid in [
        direct.to_string(),
        format!("{direct}{}\n", " ".repeat(65536)),
    ] {
        let (stream, server) = UnixStream::pair().unwrap();
        let respond = async move {
            let mut server = BufReader::new(server);
            server.read_line(&mut String::new()).await.unwrap();
            // A bounded reader may close before the entire oversized frame is sent.
            let _ = server.write_all(invalid.as_bytes()).await;
        };
        let (reply, ()) = tokio::join!(client.resolve_stream(stream, &host), respond);
        assert_eq!(reply.unwrap_err().code, ErrorCode::ProtocolError);
    }
}

#[tokio::test]
async fn limits_independent_dials_per_host_and_serializes_master_creation() {
    let dials = DialLimiter::default();
    let mut active = Vec::new();
    for _ in 0..4 {
        active.push(dials.acquire("dev", false, Instant::now()).await.unwrap());
    }
    assert!(dials.acquire("dev", false, Instant::now()).await.is_err());
    let _other = dials.acquire("other", true, Instant::now()).await.unwrap();
    active.pop();
    assert!(dials.acquire("dev", true, Instant::now()).await.is_err());
    drop(active);
    let _master = dials.acquire("dev", true, Instant::now()).await.unwrap();
    assert!(dials.acquire("dev", true, Instant::now()).await.is_err());
}
