use super::*;
use std::io::{BufRead, Write};
use tokio::io::AsyncReadExt;

#[test]
fn mock_sidecar_process() {
    let Some(ready) = std::env::var_os("ELO_TEST_SIDECAR_READY") else {
        return;
    };
    if std::env::var_os("ELO_TEST_SIDECAR_CRASH").is_some() {
        std::process::exit(17);
    }
    std::fs::write(&ready, "ready").unwrap();
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).unwrap();
    assert_eq!(line, "stop\n");
    let mut file = std::fs::File::create(ready).unwrap();
    file.write_all(b"stopped gracefully").unwrap();
}

#[tokio::test]
async fn sidecar_health_graceful_stop_crash_and_missing_download() {
    let directory = tempfile::tempdir().unwrap();
    let ready = directory.path().join("ready");
    let mut supervisor = SidecarSupervisor::new().unwrap();
    let (url, health) = match tokio::net::TcpListener::bind("127.0.0.1:0").await {
        Ok(listener) => {
            let url = format!("http://{}/health", listener.local_addr().unwrap())
                .parse()
                .unwrap();
            let ready = ready.clone();
            let server = tokio::spawn(async move {
                while let Ok((mut socket, _)) = listener.accept().await {
                    let mut request = [0; 1_024];
                    if socket.read(&mut request).await.unwrap_or(0) == 0 {
                        continue;
                    }
                    let status = if std::fs::read_to_string(&ready).is_ok_and(|s| s == "ready") {
                        "200 OK"
                    } else {
                        "503 Unavailable"
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                }
            });
            (url, Some(server))
        }
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            eprintln!("TCP listen denied; using the mock process's readiness file as a probe");
            supervisor.control.readiness_marker = Some(ready.clone());
            ("http://127.0.0.1/health".parse().unwrap(), None)
        }
        Err(error) => panic!("cannot bind the sidecar health mock: {error}"),
    };
    let runtime = RuntimeId::LocalVoice;
    assert_eq!(
        supervisor.start(runtime).await.unwrap().state,
        RuntimePhase::NeedsDownload
    );
    let missing = RuntimeSpec::new(directory.path().join("not-downloaded"));
    supervisor.configure(runtime, missing).unwrap();
    assert_eq!(
        supervisor.start(runtime).await.unwrap().state,
        RuntimePhase::NeedsDownload
    );

    let mut spec = RuntimeSpec::new(std::env::current_exe().unwrap());
    spec.args = vec![
        "--exact".into(),
        "supervisor::tests::mock_sidecar_process".into(),
        "--nocapture".into(),
    ];
    spec.env.insert(
        "ELO_TEST_SIDECAR_READY".into(),
        ready.to_str().unwrap().into(),
    );
    spec.shutdown_stdin = Some(b"stop\n".to_vec());
    spec.health_url = Some(url);
    spec.startup_timeout = Duration::from_secs(5);
    supervisor.configure(runtime, spec.clone()).unwrap();
    let running = supervisor.start(runtime).await.unwrap();
    assert_eq!(running.state, RuntimePhase::Running);
    assert!(running.pid.is_some());
    assert_eq!(supervisor.start(runtime).await.unwrap().pid, running.pid);
    let stopped = supervisor.stop(runtime).await.unwrap();
    assert_eq!(stopped.state, RuntimePhase::Stopped);
    assert_eq!(stopped.exit_code, Some(0));
    assert_eq!(
        std::fs::read_to_string(&ready).unwrap(),
        "stopped gracefully"
    );

    spec.env
        .insert("ELO_TEST_SIDECAR_CRASH".into(), "true".into());
    supervisor.configure(runtime, spec).unwrap();
    let crashed = supervisor.start(runtime).await.unwrap();
    assert_eq!(crashed.state, RuntimePhase::Crashed);
    assert_eq!(crashed.exit_code, Some(17));
    supervisor.shutdown().await.unwrap();
    if let Some(health) = health {
        health.abort();
    }
}
