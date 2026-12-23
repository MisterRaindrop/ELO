#[cfg(unix)]
use std::path::PathBuf;

use std::{
    collections::{BTreeMap, VecDeque},
    fs,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use elo_agent_hub::{
    AgentHubModule, AgentHubOptions,
    config_editor::{
        AgentClient, ManagedMcpEntry, McpConfigState, McpEdit, edit_config, edit_file,
        inspect_config,
    },
    instructions::{
        InstructionEdit, InstructionOptions, InstructionState, InstructionStore,
        InstructionsConfig, Placement, edit_instruction, edit_instruction_file,
        edit_remote_instruction, inspect_instruction, instruction_revision,
    },
    mcp_install::edit_remote_mcp,
    module::RPC_METHODS,
    remote_mcp_bridge::{
        AgentHubMcpBackend, McpCaller, ProxyDescriptor, RelayEndpoint, RelayProvider, RelayState,
        RemoteMcpBridge,
    },
    remote_share_store::{RemoteShareStore, SharePolicyPatch, host_target_key},
    shim::{SCRIPT, ShimOptions, ShimUpstream, validate_profile},
    skills::{
        LocalSkillInstaller, SkillAsset, SkillCatalog, SkillSource, SkillState, SkillTree,
        compute_skill_digest, read_skill_tree,
    },
};
#[cfg(unix)]
use elo_agent_hub::{
    mcp_install::inspect_remote_mcp,
    shim::install_remote_shim,
    skills::{
        discover_skills, inspect_remote_skills, install_remote_skill, is_skill_tree_path,
        uninstall_remote_skill,
    },
};
use elo_protocol::{
    domain::DomainId,
    error::{CoreError, CoreResult, ErrorCode},
    rpc::RpcRequest,
    snapshot::{HostKind, HostRecord},
    traits::{
        CommandOutput, CommandRequest, CoreModule, HostStoreApi, RemoteCommandRunnerApi,
        RemoteEntry, RemoteReadResult,
    },
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

fn managed(profile: &str) -> ManagedMcpEntry {
    ManagedMcpEntry::new("/tmp/a 'b/moshi-mcp-stdio", profile).unwrap()
}

fn install() -> McpEdit {
    McpEdit::Upsert { force: false }
}

#[test]
fn json_config_preserves_unrelated_bytes_and_backups() {
    let dir = tempdir().unwrap();
    let path = dir.path().join(".claude.json");
    let peer = r#""another": { "command":"agent", "args":["\"}"] }"#;
    let original = format!(
        "\u{feff}{{\r\n\t\"mcpServers\": {{\r\n\t\t{peer}\r\n\t}},\r\n\t\"flags\": [1,  3]\r\n}}\r\n"
    );
    fs::write(&path, &original).unwrap();
    let expected = managed("dev");
    assert!(edit_file(AgentClient::Claude, &path, &expected, None, install()).unwrap());
    let installed = fs::read_to_string(&path).unwrap();
    assert!(installed.starts_with("\u{feff}{\r\n\t\"mcpServers\""));
    assert!(installed.contains(peer));
    assert!(installed.contains("\"flags\": [1,  3]"));
    assert!(installed.replace("\r\n", "").find('\n').is_none());
    assert_eq!(
        inspect_config(AgentClient::Claude, Some(&installed), &expected, None).state,
        McpConfigState::Installed
    );
    assert!(!edit_file(AgentClient::Claude, &path, &expected, None, install()).unwrap());
    assert!(edit_file(AgentClient::Claude, &path, &expected, None, McpEdit::Remove).unwrap());
    assert_eq!(
        fs::read_to_string(dir.path().join(".claude.json.moshi-backup")).unwrap(),
        original
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), original);
    assert!(!edit_file(AgentClient::Claude, &path, &expected, None, McpEdit::Remove).unwrap());
}

#[test]
fn mcp_backup_skips_third_party_secrets_in_json_and_toml() {
    for (client, original) in [
        (
            AgentClient::Claude,
            r#"{"mcpServers":{"other":{"url":"https://username:value@host.test"}}}"#,
        ),
        (
            AgentClient::Agy,
            r#"{"mcpServers":{"other":{"url":"https://host.test/?key=value"}}}"#,
        ),
        (
            AgentClient::Claude,
            r#"{"mcpServers":{"third":{"env":{"TOKEN":"sensitive"}}}}"#,
        ),
        (
            AgentClient::Agy,
            r#"{"mcpServers":{"third":{"headers":{"Authorization":"sensitive"}}}}"#,
        ),
        (
            AgentClient::Codex,
            "[mcp_servers.third.http_headers]\nX = 'sensitive'\n",
        ),
        (
            AgentClient::Codex,
            "[mcp_servers.third]\nbearer_token = 'sensitive'\n",
        ),
    ] {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config");
        fs::write(&path, original).unwrap();
        assert!(edit_file(client, &path, &managed("dev"), None, install()).unwrap());
        assert!(!dir.path().join("config.moshi-backup").exists());
    }
}

#[test]
fn blank_json_configs_are_unconfigured_and_install_cleanly() {
    let expected = managed("dev");
    for client in [AgentClient::Agy, AgentClient::Claude] {
        for raw in ["", " \r\n\t", "\u{feff} "] {
            let dir = tempdir().unwrap();
            let path = dir.path().join("mcp_config.json");
            fs::write(&path, raw).unwrap();
            assert_eq!(
                inspect_config(client, Some(raw), &expected, None).state,
                McpConfigState::NotInstalled
            );
            assert!(!edit_file(client, &path, &expected, None, McpEdit::Remove).unwrap());
            assert_eq!(fs::read_to_string(&path).unwrap(), raw);
            assert!(edit_file(client, &path, &expected, None, install()).unwrap());
            let installed = fs::read_to_string(&path).unwrap();
            assert_eq!(
                installed,
                edit_config(client, None, &expected, None, install())
                    .unwrap()
                    .unwrap()
            );
            assert!(installed.ends_with("}\n"));
            let config: Value = serde_json::from_str(&installed).unwrap();
            assert_eq!(
                config["mcpServers"]["moshi"]["args"],
                json!(["--profile", "dev"])
            );
            assert!(edit_file(client, &path, &expected, None, McpEdit::Remove).unwrap());
        }
    }
}

#[test]
fn client_json_schemas_and_jsonc_comments_round_trip() {
    let expected = managed("dev");
    for client in [
        AgentClient::Agy,
        AgentClient::Gemini,
        AgentClient::Cursor,
        AgentClient::OpenCode,
    ] {
        let source = if client == AgentClient::OpenCode {
            "{\n  // sensible default\n  \"mcp\": { \"other\": {\"enabled\": false}, /* keep this */ },\n}\n"
        } else {
            "{\n  \"mcpServers\": { \"other\": {\"args\": []} }\n}\n"
        };
        let installed = edit_config(client, Some(source), &expected, None, install())
            .unwrap()
            .unwrap();
        assert!(installed.contains("\"other\":"));
        if client == AgentClient::OpenCode {
            assert!(installed.contains("\"type\":\"local\""));
            assert!(installed.contains("/* keep this */"));
            assert!(installed.contains("// sensible default"));
        }
        assert_eq!(
            inspect_config(client, Some(&installed), &expected, None).state,
            McpConfigState::Installed
        );
        let removed = edit_config(client, Some(&installed), &expected, None, McpEdit::Remove)
            .unwrap()
            .unwrap();
        assert!(removed.contains("\"other\":"));
        assert_eq!(
            inspect_config(client, Some(&removed), &expected, None).state,
            McpConfigState::NotInstalled
        );
        let blank = edit_config(client, None, &expected, None, install())
            .unwrap()
            .unwrap();
        assert_eq!(
            inspect_config(client, Some(&blank), &expected, None).state,
            McpConfigState::Installed
        );
    }
}

#[test]
fn toml_config_preserves_tables_multiline_and_comments() {
    let dir = tempdir().unwrap();
    let path = dir.path().join(".codex/config.toml");
    fs::create_dir(path.parent().unwrap()).unwrap();
    let original = concat!(
        "\u{feff}# settings\r\n",
        "description = '''\r\n  [mcp_servers.moshi]\r\n  untouched text\r\n'''\r\n",
        "mcp_servers.'moshi'.command = '/obsolete/moshi-mcp-stdio' # keep me\r\n",
        "mcp_servers.'moshi'.args = [\r\n '--profile',\r\n 'dev',\r\n]\r\n",
        "dates = [2024-02-29T16:00:00Z, 2026-08-23 10:00:00, 0xff]\r\n",
        "[[projects]]\r\nname = 'first'\r\n[[projects]]\r\nname = 'second'\r\n",
        "welcome = { sequence = [\r\n 1, 2\r\n] }\r\n",
        "[mcp_servers.other]\r\ncommand = 'other'\r\n[features]\r\nkeep = true\r\n",
    );
    fs::write(&path, original).unwrap();
    let expected = managed("dev");
    assert_eq!(
        inspect_config(AgentClient::Codex, Some(original), &expected, None).state,
        McpConfigState::Outdated
    );
    assert!(edit_file(AgentClient::Codex, &path, &expected, None, install()).unwrap());
    let changed = fs::read_to_string(&path).unwrap();
    assert!(changed.contains("  [mcp_servers.moshi]\r\n  untouched text"));
    assert!(changed.contains("# keep me\r\n"));
    assert!(
        changed
            .contains("[mcp_servers.other]\r\ncommand = 'other'\r\n[features]\r\nkeep = true\r\n")
    );
    assert_eq!(
        inspect_config(AgentClient::Codex, Some(&changed), &expected, None).state,
        McpConfigState::Installed
    );
    assert!(edit_file(AgentClient::Codex, &path, &expected, None, McpEdit::Remove).unwrap());
    assert_eq!(
        fs::read_to_string(path.with_extension("toml.moshi-backup")).unwrap(),
        original
    );
}

#[test]
fn config_conflicts_keep_custom_entries_and_malformed_configs_safe() {
    let expected = managed("dev");
    for (client, invalid) in [
        (
            AgentClient::Claude,
            "{\"mcpServers\": {}, \"mcpServers\": {}}",
        ),
        (AgentClient::Claude, "{"),
        (
            AgentClient::Codex,
            "[mcp_servers.moshi]\ncommand = 'a'\ncommand = 'b'",
        ),
        (
            AgentClient::Codex,
            "[mcp_servers.moshi]\nargs = ['missing' 'comma']",
        ),
        (AgentClient::Codex, "extra=2026-02-29\n"),
    ] {
        assert_eq!(
            inspect_config(client, Some(invalid), &expected, None).state,
            McpConfigState::ParseError
        );
        assert!(
            edit_config(
                client,
                Some(invalid),
                &expected,
                None,
                McpEdit::Upsert { force: true }
            )
            .is_err()
        );
    }
    let hosted = r#"{"mcpServers":{"moshi":{"type":"http","url":"http://127.0.0.1:8765/mcp","headers":{"Authorization":"Bearer top-secret"}}}}"#;
    for (url, state) in [
        (None, McpConfigState::Conflict),
        (Some("http://127.0.0.1:8765/mcp"), McpConfigState::Outdated),
    ] {
        let inspected = inspect_config(AgentClient::Claude, Some(hosted), &expected, url);
        assert_eq!(inspected.state, state);
        assert!(
            !serde_json::to_string(&inspected)
                .unwrap()
                .contains("top-secret")
        );
    }
    let other = edit_config(AgentClient::Codex, None, &managed("other"), None, install())
        .unwrap()
        .unwrap();
    assert_eq!(
        inspect_config(AgentClient::Codex, Some(&other), &expected, None).state,
        McpConfigState::OtherProfile
    );
    assert_eq!(
        edit_config(
            AgentClient::Codex,
            Some(&other),
            &expected,
            None,
            McpEdit::Remove
        )
        .unwrap_err()
        .code,
        ErrorCode::Conflict
    );
    assert!(
        edit_config(
            AgentClient::Codex,
            Some(&other),
            &expected,
            None,
            McpEdit::Upsert { force: true }
        )
        .unwrap()
        .is_some()
    );
}

#[cfg(unix)]
#[test]
fn config_aliases_serialize_and_unsafe_backup_fails_closed() {
    use std::os::unix::fs::symlink;

    let dir = tempdir().unwrap();
    let target = dir.path().join("real.json");
    let alias = dir.path().join("alias.json");
    let backup = dir.path().join("real.json.moshi-backup");
    fs::write(&target, "{}").unwrap();
    symlink(&target, &alias).unwrap();
    symlink(&target, &backup).unwrap();
    assert_eq!(
        edit_file(
            AgentClient::Claude,
            &alias,
            &managed("dev"),
            None,
            install()
        )
        .unwrap_err()
        .code,
        ErrorCode::Forbidden
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "{}");
    fs::remove_file(backup).unwrap();
    let changed: Vec<_> = std::thread::scope(|threads| {
        let threads: Vec<_> = [&target, &alias, &target, &alias]
            .into_iter()
            .map(|path| {
                threads.spawn(move || {
                    edit_file(AgentClient::Claude, path, &managed("dev"), None, install()).unwrap()
                })
            })
            .collect();
        threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect()
    });
    assert_eq!(changed.into_iter().filter(|changed| *changed).count(), 1);
    assert!(fs::symlink_metadata(alias).unwrap().is_symlink());
}

fn instruction<'a>(
    profile: &'a str,
    body: &'a str,
    placement: Placement,
) -> InstructionOptions<'a> {
    InstructionOptions {
        profile,
        body,
        placement,
    }
}

#[test]
fn instruction_fence_retains_bom_crlf_and_eof_and_ignores_markdown_examples() {
    let source =
        "\u{feff}User text\r\n\r\n```html\r\n<!-- moshi:managed:end -->\r\n```\r\nlast line";
    for placement in [Placement::Top, Placement::Bottom] {
        let options = instruction("dev", "First\r\nSecond", placement);
        let installed = edit_instruction(Some(source), options, InstructionEdit::Apply, false)
            .unwrap()
            .unwrap();
        assert!(installed.starts_with('\u{feff}'));
        assert!(installed.contains("First\r\nSecond\r\n"));
        assert_eq!(
            inspect_instruction(Some(&installed), options).state,
            InstructionState::Installed
        );
        assert!(
            edit_instruction(Some(&installed), options, InstructionEdit::Apply, false)
                .unwrap()
                .is_none()
        );
        assert_eq!(
            edit_instruction(Some(&installed), options, InstructionEdit::Remove, false)
                .unwrap()
                .as_deref(),
            Some(source)
        );
        let drift = installed.replace("First", "Drift");
        assert_eq!(
            inspect_instruction(Some(&drift), options).state,
            InstructionState::Drift
        );
        assert_eq!(
            edit_instruction(Some(&drift), options, InstructionEdit::Remove, false)
                .unwrap_err()
                .message,
            "drift"
        );
        assert!(
            edit_instruction(Some(&drift), options, InstructionEdit::Apply, true)
                .unwrap()
                .is_some()
        );
        let other = instruction("other", "First\nSecond", placement);
        assert_eq!(
            inspect_instruction(Some(&installed), other).state,
            InstructionState::OtherProfile
        );
    }
    assert_eq!(
        instruction_revision("First\r\nSecond\n"),
        instruction_revision("First\nSecond")
    );
    let options = instruction("dev", "body", Placement::Bottom);
    assert!(
        edit_instruction(
            Some("```\nunclosed"),
            options,
            InstructionEdit::Apply,
            false
        )
        .is_err()
    );
    assert!(
        edit_instruction(
            Some("<!-- moshi:managed:end -->"),
            options,
            InstructionEdit::Remove,
            true
        )
        .is_err()
    );
}

#[test]
fn instruction_store_and_git_guard_are_read_only_on_failure() {
    let dir = tempdir().unwrap();
    let store = InstructionStore::new(dir.path());
    let config = InstructionsConfig {
        common: " common\n".into(),
        by_client: BTreeMap::from([(" codex ".into(), "client".into())]),
        by_host: BTreeMap::from([("local".into(), "host".into())]),
        ..Default::default()
    };
    let config = store.save(config).unwrap();
    assert_eq!(store.get().unwrap(), config);
    assert_eq!(
        config.compose(AgentClient::Codex, "local"),
        "common\n\nclient\n\nhost"
    );
    assert!(
        store
            .save(InstructionsConfig {
                common: "<!-- moshi:managed:end -->".into(),
                ..config.clone()
            })
            .is_err()
    );
    assert_eq!(store.get().unwrap(), config);
    let git = dir.path().join("project");
    fs::create_dir_all(git.join(".git")).unwrap();
    let path = git.join("AGENTS.md");
    assert_eq!(
        edit_instruction_file(
            &path,
            instruction("dev", "test", Placement::Top),
            InstructionEdit::Apply,
            false
        )
        .unwrap_err()
        .code,
        ErrorCode::Forbidden
    );
    assert!(!path.exists());
}

fn asset(slug: &str) -> SkillAsset {
    SkillAsset::from_tree(
        slug,
        SkillSource::Builtin {
            plugin_key: "knowledge".into(),
        },
        skill_files("first"),
    )
    .unwrap()
}

fn skill_files(body: &str) -> SkillTree {
    BTreeMap::from([
        (
            "SKILL.md".into(),
            format!("---\nname: sample\ndescription: A skill\n---\n\n{body}\n").into_bytes(),
        ),
        ("docs/help text.txt".into(), b"binary\x00text".to_vec()),
    ])
}

fn managed_example(body: &str) -> SkillAsset {
    let mut tree = skill_files(body);
    let digest = compute_skill_digest(&tree);
    for name in [
        ".env",
        "keys/tls.KEY",
        "id_ed25519",
        "credentials.json",
        "secret.pem",
    ] {
        tree.insert(name.into(), b"private".to_vec());
    }
    let source = SkillSource::Managed {
        upstream: BTreeMap::from([
            ("originPath".into(), json!("/private/local-only")),
            ("pluginId".into(), json!("private-plugin")),
        ]),
    };
    let asset = SkillAsset::from_tree("sample", source, tree).unwrap();
    assert_eq!(asset.digest, digest);
    asset
}

fn original_skill(home: &std::path::Path) -> std::path::PathBuf {
    let original = home.join(".agents/skills/sample");
    fs::create_dir_all(original.join(".git")).unwrap();
    fs::create_dir_all(original.join("docs")).unwrap();
    fs::write(original.join(".git/config"), "history").unwrap();
    fs::write(original.join(".env"), "personal").unwrap();
    for (name, data) in skill_files("before") {
        fs::write(original.join(name), data).unwrap();
    }
    original
}

#[test]
fn preserve_local_skill_until_adopted_with_consent() {
    let dir = tempdir().unwrap();
    let original = original_skill(dir.path());
    let installer = LocalSkillInstaller {
        home: dir.path(),
        profile: "dev",
        write_enabled: false,
    };
    let receipt = dir.path().join(".moshi/hub-assets/skills-receipt.json");
    let entry = || {
        serde_json::from_slice::<Value>(&fs::read(&receipt).unwrap()).unwrap()["profiles"]["dev"]["sample"].clone()
    };
    let first = managed_example("before");
    let next = managed_example("after");
    assert!(installer.install(&first, false).unwrap());
    assert_eq!(entry()["ownership"], "preexisting");
    assert!(installer.install(&next, false).is_err());
    assert!(installer.uninstall("sample", true).unwrap());
    assert_eq!(fs::read(original.join(".git/config")).unwrap(), b"history");
    assert_eq!(fs::read(original.join(".env")).unwrap(), b"personal");
    assert!(installer.install(&first, false).unwrap());
    assert!(installer.install(&next, true).unwrap());
    assert_eq!(entry()["ownership"], "adopted_with_consent");
    assert!(!original.join(".env").exists());
    assert!(!original.join("keys/tls.KEY").exists());
    assert!(installer.uninstall("sample", false).unwrap());
    assert!(!original.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn preserve_remote_skill_and_publish_only_minimal_receipt() {
    let dir = tempdir().unwrap();
    let home = fs::canonicalize(dir.path()).unwrap();
    let runner = MockRunner {
        shell_home: Some(home.clone()),
        ..Default::default()
    };
    let original = original_skill(&home);
    let first = managed_example("before");
    let next = managed_example("after");
    let receipt = home.join(".moshi/hub-assets/skills-receipt.json");
    let entry = || {
        serde_json::from_slice::<Value>(&fs::read(&receipt).unwrap()).unwrap()["profiles"]["dev"]["sample"].clone()
    };
    assert!(
        install_remote_skill(&runner, "remote", "dev", &first, false, false)
            .await
            .unwrap()
    );
    let saved = entry();
    assert_eq!(saved["ownership"], "preexisting");
    assert_eq!(saved["sourceKind"], "managed");
    assert_eq!(saved.as_object().unwrap().len(), 4);
    assert!(!fs::read_to_string(&receipt).unwrap().contains("private"));
    assert!(
        install_remote_skill(&runner, "remote", "dev", &next, false, false)
            .await
            .is_err()
    );
    assert!(
        uninstall_remote_skill(&runner, "remote", "dev", "sample", true)
            .await
            .unwrap()
    );
    assert_eq!(fs::read(original.join(".git/config")).unwrap(), b"history");
    assert_eq!(fs::read(original.join(".env")).unwrap(), b"personal");
    assert!(
        install_remote_skill(&runner, "remote", "dev", &next, true, false)
            .await
            .unwrap()
    );
    assert_eq!(entry()["ownership"], "adopted_with_consent");
    assert!(!original.join(".env").exists());
    assert!(!original.join("keys/tls.KEY").exists());
    assert!(
        uninstall_remote_skill(&runner, "remote", "dev", "sample", false)
            .await
            .unwrap()
    );
    assert!(!original.exists());
}

#[test]
fn managed_skill_receipt_roundtrips_upstream_and_allows_version_changes() {
    let home = tempdir().unwrap();
    let installer = LocalSkillInstaller {
        home: home.path(),
        profile: "dev",
        write_enabled: false,
    };
    let mut source = json!({
        "kind": "managed",
        "upstream": {
            "originHostId": "local", "originHostName": "Mac", "originClient": "claude-plugin",
            "originPath": "/plugins/tool/skills/sample", "pluginId": "tool@market",
            "version": "1", "upstreamUpdateAvailable": true
        }
    });
    let build = |value: &Value, body| {
        let source: SkillSource = serde_json::from_value(value.clone()).unwrap();
        SkillAsset::from_tree("sample", source, skill_files(body)).unwrap()
    };
    let first = build(&source, "first");
    assert!(installer.install(&first, false).unwrap());
    assert!(installer.install(&asset("other"), false).unwrap());
    let receipt = home.path().join(".moshi/hub-assets/skills-receipt.json");
    let saved: Value = serde_json::from_slice(&fs::read(receipt).unwrap()).unwrap();
    assert_eq!(saved["profiles"]["dev"]["sample"]["source"], source);
    assert_eq!(
        installer.inspect(&asset("sample")).state,
        SkillState::Conflict
    );
    source["upstream"]["version"] = json!("2");
    let second = build(&source, "second");
    assert_eq!(
        installer.inspect(&second).state,
        SkillState::UpdateAvailable
    );
    assert!(installer.install(&second, false).unwrap());
    assert!(installer.uninstall("sample", false).unwrap());
}

#[test]
fn local_skill_provenance_update_drift_and_profile_protection() {
    let dir = tempdir().unwrap();
    let installer = LocalSkillInstaller {
        home: dir.path(),
        profile: "dev",
        write_enabled: false,
    };
    let asset = asset("sample");
    assert_eq!(installer.inspect(&asset).state, SkillState::NotInstalled);
    assert!(installer.install(&asset, false).unwrap());
    assert!(!installer.install(&asset, false).unwrap());
    assert_eq!(installer.inspect(&asset).state, SkillState::Installed);
    let latest =
        SkillAsset::from_tree("sample", asset.source.clone(), skill_files("second")).unwrap();
    assert_eq!(
        installer.inspect(&latest).state,
        SkillState::UpdateAvailable
    );
    assert!(installer.install(&latest, false).unwrap());
    assert_eq!(installer.inspect(&latest).state, SkillState::Installed);
    let other = LocalSkillInstaller {
        profile: "other",
        ..installer
    };
    assert_eq!(other.inspect(&latest).state, SkillState::Conflict);
    assert!(other.uninstall("sample", true).is_err());

    let tree = dir.path().join(".agents/skills/sample");
    assert_eq!(
        compute_skill_digest(&read_skill_tree(&tree).unwrap()),
        latest.digest
    );
    fs::write(tree.join("SKILL.md"), "edited").unwrap();
    assert_eq!(installer.inspect(&latest).state, SkillState::Modified);
    assert_eq!(
        installer.uninstall("sample", false).unwrap_err().message,
        "modified"
    );
    assert!(installer.uninstall("sample", true).unwrap());
    assert!(!tree.exists());
    assert_eq!(installer.inspect(&latest).state, SkillState::NotInstalled);
}

#[cfg(unix)]
#[test]
fn skill_catalog_rejects_links_traversal_and_unmanaged_placements() {
    use std::os::unix::fs::symlink;
    let root = tempdir().unwrap();
    let skill = root.path().join("sample");
    let outside = root.path().join("outside");
    fs::create_dir(&skill).unwrap();
    fs::write(&outside, "preserve").unwrap();
    symlink(&outside, skill.join("SKILL.md")).unwrap();
    assert!(read_skill_tree(&skill).is_err());
    assert!(discover_skills(root.path(), "test").is_err());
    fs::remove_file(skill.join("SKILL.md")).unwrap();
    fs::write(skill.join("SKILL.md"), "# safe").unwrap();
    assert_eq!(
        discover_skills(root.path(), "test").unwrap()[0].slug,
        "sample"
    );
    let outside_dir = root.path().join("user-files");
    fs::create_dir(&outside_dir).unwrap();
    symlink(&outside_dir, root.path().join(".agents")).unwrap();
    let installer = LocalSkillInstaller {
        home: root.path(),
        profile: "dev",
        write_enabled: false,
    };
    assert!(installer.install(&asset("sample"), true).is_err());
    assert_eq!(fs::read_dir(outside_dir).unwrap().count(), 0);
    for path in [
        "../bad",
        "a/../bad",
        "/abs",
        "C:\\bad",
        "a/COM1.txt",
        "a/b\n",
        "a//b",
    ] {
        assert!(!is_skill_tree_path(path), "{path}");
    }
}

#[test]
fn share_store_persists_grant_epoch_identity_and_policy() {
    let dir = tempdir().unwrap();
    let first = ssh_host("one", "Example.NET");
    let duplicate = ssh_host("two", "example.net");
    let store = RemoteShareStore::new(dir.path());
    let grant = store
        .enable(
            &first,
            SharePolicyPatch {
                allow_write: Some(true),
                allow_cross_host_raw: None,
            },
        )
        .unwrap();
    assert!(
        store
            .enable(&duplicate, SharePolicyPatch::default())
            .is_err()
    );
    assert!(store.valid(&grant).unwrap());
    let reopened = RemoteShareStore::new(dir.path());
    assert_eq!(reopened.active_grant(&first).unwrap(), Some(grant.clone()));
    let next = reopened
        .update_policy(
            &first,
            SharePolicyPatch {
                allow_cross_host_raw: Some(true),
                allow_write: None,
            },
        )
        .unwrap();
    assert!(
        next.grant_epoch > grant.grant_epoch
            && next.policy.allow_write
            && next.policy.allow_cross_host_raw
    );
    assert!(!store.valid(&grant).unwrap());
    let replacement = ssh_host("one", "replacement.example");
    assert!(store.active_grant(&replacement).unwrap().is_none());
    assert!(
        store
            .update_policy(&replacement, SharePolicyPatch::default())
            .is_err()
    );
    let new_grant = store
        .enable(&replacement, SharePolicyPatch::default())
        .unwrap();
    assert!(
        new_grant.min_raw_at.is_some()
            && !new_grant.policy.allow_cross_host_raw
            && !new_grant.policy.allow_write
    );
    store.remove("one").unwrap();
    let final_grant = reopened
        .enable(&duplicate, SharePolicyPatch::default())
        .unwrap();
    assert!(final_grant.grant_epoch > new_grant.grant_epoch);
}

fn ssh_host(id: &str, hostname: &str) -> HostRecord {
    HostRecord {
        id: id.into(),
        name: format!("Host {id}"),
        kind: HostKind::Ssh,
        hostname: Some(hostname.into()),
        port: Some(22),
        username: Some("git".into()),
        identity_file: None,
        ssh_config_alias: None,
    }
}

#[test]
fn shim_validates_paths_and_profile_and_delegates_to_rust() {
    for profile in ["", "..", ".", "home dir", "../other", "nul\0", "bad\n"] {
        assert!(validate_profile(profile).is_err());
    }
    let mut options = ShimOptions {
        profile: "test".into(),
        daemon: "/opt/Moshi Hub/moshi-daemon".into(),
        upstream: ShimUpstream::LocalSocket("/tmp/moshi.sock".into()),
        cache: "/tmp/moshi tools.json".into(),
    };
    assert!(
        options
            .runtime_pointer()
            .unwrap()
            .contains("MOSHI_MCP_EXEC=/opt/Moshi Hub/moshi-daemon\n")
    );
    assert!(SCRIPT.contains("exec \"$daemon\" mcp-stdio"));
    assert!(!SCRIPT.contains("ELECTRON_RUN_AS_NODE"));
    options.cache = "/tmp/key\nMOSHI_MCP_EXEC=/bin/false".into();
    assert!(options.runtime_pointer().is_err());
    options.cache = "relative".into();
    assert!(options.runtime_pointer().is_err());
}

#[cfg(unix)]
#[test]
fn local_shim_runs_the_binary_with_literal_arguments() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempdir().unwrap();
    let daemon = dir.path().join("moshi; daemon 'quoted'");
    let cache = dir.path().join("tools `literal`.json");
    let socket = dir.path().join("a socket");
    fs::write(
        &daemon,
        "#!/bin/sh\nfor arg do printf '%s\\n' \"$arg\"; done\n",
    )
    .unwrap();
    fs::set_permissions(&daemon, fs::Permissions::from_mode(0o700)).unwrap();
    let installed = elo_agent_hub::shim::install_local_shim(
        dir.path(),
        &ShimOptions {
            profile: "dev".into(),
            daemon,
            cache: cache.clone(),
            upstream: ShimUpstream::LocalSocket(socket.clone()),
        },
    )
    .unwrap();
    let result = std::process::Command::new(&installed.command)
        .args(["--profile", "dev"])
        .output()
        .unwrap();
    assert!(result.status.success());
    assert_eq!(
        String::from_utf8(result.stdout).unwrap(),
        format!(
            "mcp-stdio\n--socket\n{}\n--cache\n{}\n--profile\ndev\n--mode\nlocal\n",
            socket.display(),
            cache.display()
        )
    );
    assert_eq!(
        fs::metadata(installed.runtime)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
}

#[derive(Default)]
struct MockRunner {
    calls: Mutex<Vec<CommandRequest>>,
    outputs: Mutex<BTreeMap<String, VecDeque<String>>>,
    #[cfg(unix)]
    shell_home: Option<PathBuf>,
}

impl MockRunner {
    fn output(&self, command: &str, output: impl Into<String>) {
        self.outputs
            .lock()
            .unwrap()
            .entry(command.to_owned())
            .or_default()
            .push_back(output.into());
    }
}

#[async_trait]
impl RemoteCommandRunnerApi for MockRunner {
    async fn exec_command(&self, request: CommandRequest) -> CoreResult<CommandOutput> {
        self.calls.lock().unwrap().push(request.clone());
        assert_eq!(request.executable, "sh");
        assert_eq!(request.args[0], "-c");
        assert_eq!(request.host_id, "remote");
        assert!(request.cwd.is_none() && request.env.is_empty() && request.timeout_ms.is_some());
        let stdout = {
            let mut outputs = self.outputs.lock().unwrap();
            let mode = request.args.get(3).map_or("", String::as_str);
            outputs
                .get_mut(&format!("{}:{mode}", request.args[2]))
                .and_then(VecDeque::pop_front)
                .or_else(|| {
                    outputs
                        .get_mut(&request.args[2])
                        .and_then(VecDeque::pop_front)
                })
        };
        if let Some(stdout) = stdout {
            return Ok(CommandOutput {
                stdout: stdout.into_bytes(),
                stderr: vec![],
                exit_code: Some(0),
                timed_out: false,
            });
        }
        #[cfg(unix)]
        if let Some(home) = &self.shell_home {
            use std::{
                io::Write,
                process::{Command, Stdio},
            };
            let mut child = Command::new("sh")
                .args(&request.args)
                .env("HOME", home)
                .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            if let Some(input) = request.stdin {
                child.stdin.take().unwrap().write_all(&input).unwrap();
            }
            let result = child.wait_with_output().unwrap();
            if !result.status.success() {
                eprintln!(
                    "{}: {}",
                    request.args[2],
                    String::from_utf8_lossy(&result.stderr)
                );
            }
            return Ok(CommandOutput {
                stdout: result.stdout,
                stderr: result.stderr,
                exit_code: result.status.code(),
                timed_out: false,
            });
        }
        panic!("Unexpected remote runner call {}", request.args[2]);
    }

    async fn list_directory(
        &self,
        _: &str,
        _: &str,
        _: bool,
        _: Option<i64>,
        _: Option<usize>,
    ) -> CoreResult<(Vec<RemoteEntry>, bool)> {
        panic!("unexpected directory call")
    }

    async fn read_file_chunk(
        &self,
        _: &str,
        _: &str,
        _: u64,
        _: usize,
    ) -> CoreResult<RemoteReadResult> {
        panic!("unexpected read call")
    }
}

fn test_base64(text: &str) -> String {
    let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = String::new();
    for bytes in text.as_bytes().chunks(3) {
        let input = (u32::from(bytes[0]) << 16)
            | (u32::from(*bytes.get(1).unwrap_or(&0)) << 8)
            | u32::from(*bytes.get(2).unwrap_or(&0));
        for index in 0..4 {
            result.push(if index > bytes.len() {
                '='
            } else {
                alphabet[((input >> (18 - index * 6)) & 63) as usize] as char
            });
        }
    }
    result
}

fn missing_remote_file(relative: &str) -> String {
    let home = "/home/agent user";
    let target = format!("{home}/{relative}");
    format!(
        "MOSHI_AGENT_FILE_V1\n{}\n{}\tmissing\t\t0\t1\t{}\nMOSHI_AGENT_FILE_END\n",
        test_base64(home),
        test_base64(&target),
        test_base64(relative)
    )
}

#[tokio::test]
async fn mock_remote_install_keeps_paths_in_argv_and_data_on_stdin() {
    let runner = MockRunner::default();
    let profile = "test";
    runner.output(
        "moshi-agent-file-probe",
        missing_remote_file(".codex/config.toml"),
    );
    runner.output("moshi-agent-file-commit", "MOSHI_AGENT_FILE_CONFLICT\n");
    runner.output(
        "moshi-agent-file-probe",
        missing_remote_file(".codex/config.toml"),
    );
    runner.output("moshi-agent-file-commit", "MOSHI_AGENT_FILE_OK\n");
    assert!(
        edit_remote_mcp(
            &runner,
            "remote",
            AgentClient::Codex,
            profile,
            install(),
            None
        )
        .await
        .unwrap()
    );
    runner.output(
        "moshi-agent-file-probe",
        missing_remote_file(".claude/CLAUDE.md"),
    );
    runner.output("moshi-agent-file-commit", "MOSHI_AGENT_FILE_OK\n");
    let options = instruction(
        profile,
        "literal $(do not evaluate)\nUnsafe shell syntax remains data",
        Placement::Bottom,
    );
    assert!(
        edit_remote_instruction(
            &runner,
            "remote",
            AgentClient::Claude,
            options,
            InstructionEdit::Apply,
            false
        )
        .await
        .unwrap()
    );

    let calls = runner.calls.lock().unwrap();
    assert_eq!(
        &calls[0].args[3..],
        ["config", ".codex/config.toml", "codex"]
    );
    let commit = &calls[3];
    assert_eq!(
        &commit.args[3..6],
        [
            ".codex/config.toml",
            "/home/agent user/.codex/config.toml",
            "missing"
        ]
    );
    let expected = edit_config(
        AgentClient::Codex,
        None,
        &ManagedMcpEntry::new("/home/agent user/.moshi/bin/moshi-mcp-stdio", profile).unwrap(),
        None,
        install(),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        commit.args[6],
        hex::encode(Sha256::digest(expected.as_bytes()))
    );
    assert_eq!(
        commit.stdin.as_deref(),
        Some(test_base64(&expected).as_bytes())
    );
    let instruction = &calls[5];
    assert_eq!(
        &instruction.args[3..6],
        [
            ".claude/CLAUDE.md",
            "/home/agent user/.claude/CLAUDE.md",
            "missing"
        ]
    );
    let expected = edit_instruction(None, options, InstructionEdit::Apply, false)
        .unwrap()
        .unwrap();
    assert_eq!(
        instruction.stdin.as_deref(),
        Some(test_base64(&expected).as_bytes())
    );
    assert!(
        instruction
            .args
            .iter()
            .all(|argument| !argument.contains("do not evaluate"))
    );
}

#[cfg(unix)]
#[tokio::test]
async fn remote_shell_scripts_install_config_instruction_and_skill_in_temp_home() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempdir().unwrap();
    let home = fs::canonicalize(dir.path()).unwrap();
    let daemon = home.join("moshi-daemon");
    let runtime = home.join("runtime with spaces");
    fs::write(
        &daemon,
        "#!/bin/sh\nfor arg do printf '%s\\n' \"$arg\"; done\n",
    )
    .unwrap();
    fs::set_permissions(&daemon, fs::Permissions::from_mode(0o700)).unwrap();
    let runner = MockRunner {
        shell_home: Some(home.clone()),
        ..Default::default()
    };
    assert_eq!(
        install_remote_shim(
            &runner,
            "remote",
            home.to_str().unwrap(),
            daemon.to_str().unwrap(),
            runtime.to_str().unwrap(),
            "dev"
        )
        .await
        .unwrap(),
        home.join(".moshi/bin/moshi-mcp-stdio").to_str().unwrap()
    );
    let actual = std::process::Command::new(home.join(".moshi/bin/moshi-mcp-stdio"))
        .args(["--profile", "dev"])
        .output()
        .unwrap();
    assert!(actual.status.success());
    assert!(
        String::from_utf8(actual.stdout)
            .unwrap()
            .contains(&format!("--proxy-dir\n{}/mcp-proxies\n", runtime.display()))
    );
    assert!(
        edit_remote_mcp(
            &runner,
            "remote",
            AgentClient::Claude,
            "dev",
            install(),
            None
        )
        .await
        .unwrap()
    );
    assert_eq!(
        inspect_remote_mcp(
            &runner,
            "remote",
            "Test",
            "dev",
            &[AgentClient::Claude],
            None
        )
        .await
        .unwrap()
        .1[0]
            .inspection
            .state,
        McpConfigState::Installed
    );
    fs::create_dir_all(home.join(".gemini/config/skills")).unwrap();
    assert!(
        !inspect_remote_mcp(&runner, "remote", "Test", "dev", &[AgentClient::Agy], None)
            .await
            .unwrap()
            .1[0]
            .cli_installed
    );
    fs::write(
        home.join(".gemini/config/mcp_config.json"),
        r#"{"mcpServers":{"other":{"env":{"TOKEN":"sensitive"}}}}"#,
    )
    .unwrap();
    assert!(
        edit_remote_mcp(&runner, "remote", AgentClient::Agy, "dev", install(), None)
            .await
            .unwrap()
    );
    assert!(
        !home
            .join(".gemini/config/mcp_config.json.moshi-backup")
            .exists()
    );
    let config: Value =
        serde_json::from_slice(&fs::read(home.join(".gemini/config/mcp_config.json")).unwrap())
            .unwrap();
    assert_eq!(
        config["mcpServers"]["moshi"]["args"],
        json!(["--profile", "dev"])
    );
    let options = instruction("dev", "remote instruction", Placement::Top);
    assert!(
        edit_remote_instruction(
            &runner,
            "remote",
            AgentClient::Agy,
            options,
            InstructionEdit::Apply,
            false
        )
        .await
        .unwrap()
    );
    assert!(home.join(".gemini/config/GEMINI.md").is_file());
    assert!(
        edit_remote_instruction(
            &runner,
            "remote",
            AgentClient::Codex,
            options,
            InstructionEdit::Apply,
            false
        )
        .await
        .unwrap()
    );
    assert_eq!(
        inspect_instruction(
            Some(&fs::read_to_string(home.join(".codex/AGENTS.md")).unwrap()),
            options
        )
        .state,
        InstructionState::Installed
    );
    let asset = asset("sample");
    assert!(
        install_remote_skill(&runner, "remote", "dev", &asset, false, false)
            .await
            .unwrap()
    );
    let result = inspect_remote_skills(
        &runner,
        "remote",
        "dev",
        std::slice::from_ref(&asset),
        false,
    )
    .await
    .unwrap();
    assert_eq!(result[0].state, SkillState::Installed);
    assert!(result[0].placements.iter().all(|placement| placement.ok));
    assert!(home.join(".gemini/config/skills/sample").is_symlink());
    assert_eq!(
        fs::read(home.join(".claude/skills/sample/docs/help text.txt")).unwrap(),
        b"binary\0text"
    );
    fs::write(
        home.join(".agents/skills/sample/SKILL.md"),
        "custom changes",
    )
    .unwrap();
    assert_eq!(
        uninstall_remote_skill(&runner, "remote", "dev", "sample", false)
            .await
            .unwrap_err()
            .message,
        "modified"
    );
    assert!(
        uninstall_remote_skill(&runner, "remote", "dev", "sample", true)
            .await
            .unwrap()
    );
    assert!(!home.join(".agents/skills/sample").exists());
    assert!(!home.join(".gemini/config/skills/sample").is_symlink());
    assert!(
        edit_remote_mcp(
            &runner,
            "remote",
            AgentClient::Claude,
            "dev",
            McpEdit::Remove,
            None
        )
        .await
        .unwrap()
    );
    assert!(
        edit_remote_instruction(
            &runner,
            "remote",
            AgentClient::Codex,
            options,
            InstructionEdit::Remove,
            false
        )
        .await
        .unwrap()
    );
}

#[derive(Default)]
struct MockHosts(Mutex<BTreeMap<String, HostRecord>>);

#[async_trait]
impl HostStoreApi for MockHosts {
    async fn list_hosts(&self) -> CoreResult<Vec<HostRecord>> {
        Ok(self.0.lock().unwrap().values().cloned().collect())
    }
    async fn get_host(&self, host_id: &str) -> CoreResult<Option<HostRecord>> {
        Ok(self.0.lock().unwrap().get(host_id).cloned())
    }
    async fn save_host(&self, host: HostRecord) -> CoreResult<HostRecord> {
        self.0.lock().unwrap().insert(host.id.clone(), host.clone());
        Ok(host)
    }
    async fn remove_host(&self, host_id: &str) -> CoreResult<bool> {
        Ok(self.0.lock().unwrap().remove(host_id).is_some())
    }
}

struct EchoBackend;

#[async_trait]
impl AgentHubMcpBackend for EchoBackend {
    async fn tools(&self, caller: &McpCaller) -> CoreResult<Vec<Value>> {
        let mut tools = vec![json!({"name":"kb_lookup"})];
        if let McpCaller::Remote(remote) = caller {
            assert!(remote.is_authorized().await);
            if !remote.allowed_write_tools().is_empty() {
                tools.push(json!({"name":"kb_save_document"}));
            }
        }
        Ok(tools)
    }

    async fn handle(&self, caller: &McpCaller, payload: Value) -> CoreResult<Option<Value>> {
        if let McpCaller::Remote(remote) = caller
            && !remote.is_authorized().await
        {
            return Err(CoreError::forbidden("revoked"));
        }
        Ok(Some(payload))
    }
}

async fn send_json(stream: &mut (impl AsyncWriteExt + Unpin), frame: Value) {
    let mut bytes = serde_json::to_vec(&frame).unwrap();
    bytes.push(b'\n');
    stream.write_all(&bytes).await.unwrap();
}

async fn recv_json(stream: &mut (impl AsyncBufReadExt + Unpin)) -> Value {
    let mut line = String::new();
    let count = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        stream.read_line(&mut line),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(count > 0, "Expected a JSON frame");
    serde_json::from_str(&line).unwrap()
}

#[tokio::test]
async fn reverse_mcp_tunnel_registers_forwards_and_revokes() {
    let data = tempdir().unwrap();
    let host = ssh_host("remote", "host.example");
    let hosts = Arc::new(MockHosts::default());
    hosts.save_host(host.clone()).await.unwrap();
    let shares = RemoteShareStore::new(data.path());
    let grant = shares.enable(&host, SharePolicyPatch::default()).unwrap();
    let bridge = RemoteMcpBridge::new(shares.clone(), hosts.clone(), Arc::new(EchoBackend));
    let (client, daemon) = tokio::io::duplex(16 * 1024);
    let (read, mut write) = tokio::io::split(daemon);
    let mut read = BufReader::new(read);
    let (revoke, wait_for_revoke) = tokio::sync::oneshot::channel();
    let (observed, wait_for_observed) = tokio::sync::oneshot::channel();
    let (revoked, wait_for_revoked) = tokio::sync::oneshot::channel();
    let simulator = tokio::spawn(async move {
        let hello = recv_json(&mut read).await;
        assert_eq!(hello["role"], "mcp");
        assert_eq!(hello["token"], "private-token");
        send_json(
            &mut write,
            json!({"type":"hello","ok":true,"capabilities":["mcp.reverse.v1"]}),
        )
        .await;
        let register = recv_json(&mut read).await;
        assert_eq!(register["type"], "mcp.register");
        assert_eq!(register["profile"], "dev");
        assert_eq!(register["toolsCache"], json!([{"name":"kb_lookup"}]));
        send_json(&mut write, json!({"type":"mcp.registered","active":true,
            "proxySocketPath":"/tmp/runtime/relay.sock","descriptorPath":"/tmp/runtime/mcp-proxies/proxy.json"})).await;
        send_json(
            &mut write,
            json!({"type":"mcp.request","requestId":"before","payload":{"method":"tools/list"}}),
        )
        .await;
        let result = recv_json(&mut read).await;
        assert_eq!(result["requestId"], "before");
        assert_eq!(result["payload"], json!({"method":"tools/list"}));
        revoke.send(()).unwrap();
        wait_for_observed.await.unwrap();
        send_json(
            &mut write,
            json!({"type":"mcp.request","requestId":"after","payload":{"method":"tools/list"}}),
        )
        .await;
        let result = recv_json(&mut read).await;
        assert_eq!(result["requestId"], "after");
        assert_eq!(result["error"]["code"], "unauthorized");
        revoked.send(()).unwrap();
        assert_eq!(recv_json(&mut read).await["type"], "mcp.unregister");
    });
    let state = bridge
        .connect(
            host.clone(),
            grant,
            RelayEndpoint {
                stream: Box::new(client),
                token: "private-token".into(),
                remote_home: "/home/agent".into(),
                daemon_executable: "/tmp/moshi-daemon".into(),
                runtime_directory: "/tmp/runtime".into(),
            },
            "dev",
            "Test Machine",
        )
        .await
        .unwrap();
    assert_eq!(state.relay_state, RelayState::Connected);
    assert_eq!(
        state.descriptor_path.as_deref(),
        Some("/tmp/runtime/mcp-proxies/proxy.json")
    );
    wait_for_revoke.await.unwrap();
    shares.disable(&host.id).unwrap();
    observed.send(()).unwrap();

    wait_for_revoked.await.unwrap();
    bridge.disconnect(&host.id).await;
    simulator.await.unwrap();
    assert_eq!(
        bridge.status(&host.id).await.relay_state,
        RelayState::Disabled
    );
}

#[test]
fn descriptor_validation_matches_the_daemon_schema() {
    let descriptor = json!({"version":1,"pid":45,"launchNonce":"a","socketPath":"/tmp/relay.sock","registeredAtMs":1,
        "macLabel":"Mac","profile":"dev","engine":"rust"});
    let parsed = ProxyDescriptor::from_json(&serde_json::to_vec(&descriptor).unwrap()).unwrap();
    assert_eq!(parsed.profile, "dev");
    let mut bad = descriptor;
    bad["socketPath"] = json!("relative");
    assert!(ProxyDescriptor::from_json(&serde_json::to_vec(&bad).unwrap()).is_err());
}

async fn rpc(module: &AgentHubModule, method: &str, params: Value) -> Value {
    let reply = module
        .handle_rpc(RpcRequest {
            id: "test-id".into(),
            method: method.into(),
            params,
            timeout_ms: None,
        })
        .await;
    assert_eq!(reply.id, "test-id");
    assert!(reply.ok, "{method} {:?}", reply.error);
    reply.result.unwrap()
}

#[tokio::test]
async fn rpc_exposes_all_channels_and_round_trips_local_instructions() {
    let dir = tempdir().unwrap();
    let data = dir.path().join("data");
    let home = dir.path().join("home");
    fs::create_dir(&home).unwrap();
    let options = AgentHubOptions::new(&home, data, "dev");
    let module = AgentHubModule::new(options).unwrap();
    assert_eq!(module.domain_id(), DomainId::AgentHub);

    let original = rpc(&module, "agent-hub:status", Value::Null).await;
    assert_eq!(original["profile"], "dev");
    let clients: Vec<_> = original["mcpTargets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|target| target["client"].as_str().unwrap())
        .collect();
    assert_eq!(clients, ["claude", "codex", "agy"]);
    assert_eq!(original["localSocketReady"], false);
    assert_eq!(
        rpc(&module, "agent-hub:instructions-get", Value::Null).await["common"],
        ""
    );
    let save = rpc(
        &module,
        "agent-hub:instructions-save",
        json!({"common":"managed instructions","placement":"top","byClient":{"agy":"Antigravity"},"byHostClient":{"local":{"agy":"local addition"}}}),
    )
    .await;
    assert_eq!(save["ok"], true);
    let agy = json!({"hostId":"local","targetId":"local:agy:default"});
    assert_eq!(
        rpc(&module, "agent-hub:instruction-apply", agy).await["ok"],
        true
    );
    let text = fs::read_to_string(home.join(".gemini/config/GEMINI.md")).unwrap();
    assert!(text.contains("managed instructions\n\nAntigravity\n\nlocal addition"));
    let params = json!({"hostId":"local","targetId":"local:codex:default"});
    let preview = rpc(&module, "agent-hub:instruction-preview", params.clone()).await;
    assert_eq!(preview["composedBody"], "managed instructions");
    assert!(!home.join(".codex/AGENTS.md").exists());
    let apply = rpc(&module, "agent-hub:instruction-apply", params.clone()).await;
    assert_eq!(apply["ok"], true);
    assert!(
        fs::read_to_string(home.join(".codex/AGENTS.md"))
            .unwrap()
            .contains("managed instructions")
    );
    assert_eq!(
        rpc(&module, "agent-hub:instruction-remove", params).await["ok"],
        true
    );
    assert_eq!(
        fs::read_to_string(home.join(".codex/AGENTS.md")).unwrap(),
        ""
    );
    let unique: std::collections::HashSet<_> = RPC_METHODS.into_iter().collect();
    assert_eq!(unique.len(), 25);
    for method in RPC_METHODS
        .into_iter()
        .filter(|method| method.contains(":remote-"))
    {
        let result = rpc(&module, method, json!({"hostId":"missing"})).await;
        assert!(result["ok"].is_boolean(), "{method}: {result}");
    }
    module.shutdown().await.unwrap();
    let after = module
        .handle_rpc(RpcRequest {
            id: "test-id".into(),
            method: "agent-hub:status".into(),
            params: Value::Null,
            timeout_ms: None,
        })
        .await;
    assert_eq!(after.error.unwrap().code, ErrorCode::Unavailable);
}

#[tokio::test]
async fn provision_apply_requires_a_matching_ssh_target_before_mutation() {
    let dir = tempdir().unwrap();
    let host = ssh_host("remote", "current.example");
    let hosts = Arc::new(MockHosts::default());
    hosts.save_host(host.clone()).await.unwrap();
    let runner = Arc::new(MockRunner::default());
    let mut options = AgentHubOptions::new(dir.path(), dir.path().join("data"), "dev");
    options.host_store = Some(hosts);
    options.remote_runner = Some(runner.clone());
    let module = AgentHubModule::new(options).unwrap();
    let result = rpc(
        &module,
        "agent-hub:remote-provision-apply",
        json!({
            "hostId":"remote","expectedTargetKey":"old.example:22:git","enableSharing":true,
            "mcpClients":["claude"],"skillSlugs":["sample"],"instructionClients":["codex"]
        }),
    )
    .await;
    assert_eq!(result["ok"], false);
    assert_eq!(result["items"], json!([]));
    assert!(runner.calls.lock().unwrap().is_empty());
    assert_eq!(
        result["snapshot"]["remoteHosts"][0]["targetKey"],
        host_target_key(&host).unwrap()
    );
    assert_eq!(result["snapshot"]["remoteHosts"][0]["enabled"], false);
}

#[test]
fn plugin_catalog_loads_manifest_and_requires_remote_confirmation_for_kb_assets() {
    let dir = tempdir().unwrap();
    let plugin = dir.path().join("plugin");
    let path = plugin.join("assets/sample");
    fs::create_dir_all(&path).unwrap();
    fs::write(
        path.join("SKILL.md"),
        "---\nname: sample\n---\n\nUse the catalog.",
    )
    .unwrap();
    fs::write(plugin.join("moshi-plugin.json"), json!({"contributes":{
        "mcpTools":[{"name":"kb_write","readOnly":false}],
        "skills":[{"slug":"sample","path":"assets/sample","name":"Sample","description":"Test skill",
            "remoteSupported":true,"requiresTools":["kb_write"]}]
    }}).to_string()).unwrap();
    let knowledge = dir.path().join("knowledge/skills");
    fs::create_dir_all(&knowledge).unwrap();
    fs::write(
        knowledge.join("approved.md"),
        "---\nkind: skill\nstatus: approved\nname: Approved\n---\n\nReviewed body",
    )
    .unwrap();
    fs::write(
        knowledge.join("pending.md"),
        "---\nkind: skill\nstatus: pending\n---\n\nPending body",
    )
    .unwrap();
    let catalog = SkillCatalog {
        plugin_roots: BTreeMap::from([("test-plugin".into(), plugin)]),
        knowledge_skills_directory: Some(knowledge),
        ..Default::default()
    };
    let assets = catalog.list().unwrap();
    assert_eq!(assets.len(), 2);
    assert!(assets[1].requires_write);
    assert_eq!(assets[1].name, "Sample");
    assert_eq!(assets[0].preview_snippet.as_deref(), Some("Reviewed body"));
    assert!(matches!(assets[0].source, SkillSource::KbEntry { .. }));
}

struct MockRelay {
    endpoints: Mutex<VecDeque<RelayEndpoint>>,
    release_count: std::sync::atomic::AtomicUsize,
}

#[async_trait]
impl RelayProvider for MockRelay {
    async fn open(&self, _: &HostRecord) -> CoreResult<RelayEndpoint> {
        self.endpoints
            .lock()
            .unwrap()
            .pop_front()
            .ok_or_else(|| CoreError::internal("No queued mock relay"))
    }

    async fn release(&self, _: &str) {
        self.release_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }

    async fn probe(&self, _: &HostRecord) -> CoreResult<Option<Value>> {
        Ok(Some(
            json!({"checkedAt":"2026-12-12T00:00:00Z","os":"linux","arch":"arm64","supported":true,"daemonEngine":"rust"}),
        ))
    }
}

fn mock_file_probe(paths: &[&str]) -> String {
    let home = "/home/agent user";
    let mut output = format!("MOSHI_AGENT_FILE_V1\n{}\n", test_base64(home));
    for path in paths {
        output.push_str(&format!(
            "{}\tmissing\t\t0\t1\t{}\n",
            test_base64(&format!("{home}/{path}")),
            test_base64(path)
        ));
    }
    output.push_str("MOSHI_AGENT_FILE_END\n");
    output
}

fn fake_tunnel() -> (RelayEndpoint, tokio::io::DuplexStream) {
    let (stream, daemon) = tokio::io::duplex(16 * 1024);
    let endpoint = RelayEndpoint {
        stream: Box::new(stream),
        token: "token".into(),
        remote_home: "/home/agent user".into(),
        daemon_executable: "/opt/moshi daemon".into(),
        runtime_directory: "/tmp/runtime".into(),
    };
    (endpoint, daemon)
}

#[tokio::test]
async fn remote_enable_installs_rust_shim_reconnects_and_disables() {
    let dir = tempdir().unwrap();
    let host = ssh_host("remote", "host.example");
    let hosts = Arc::new(MockHosts::default());
    hosts.save_host(host.clone()).await.unwrap();
    let runner = Arc::new(MockRunner::default());
    for _ in 0..2 {
        runner.output(
            "moshi-agent-file-probe:config",
            mock_file_probe(&[".claude.json", ".codex/config.toml"]),
        );
        runner.output(
            "moshi-agent-shim",
            "MOSHI_MCP_SHIM_V1\n/home/agent user\nMOSHI_MCP_SHIM_END\n",
        );
    }
    runner.output(
        "moshi-agent-file-probe:instructions",
        mock_file_probe(&[".claude/CLAUDE.md", ".codex/AGENTS.md"]),
    );
    let (first, first_daemon) = fake_tunnel();
    let (second, second_daemon) = fake_tunnel();
    let relay = Arc::new(MockRelay {
        endpoints: Mutex::new(VecDeque::from([first, second])),
        release_count: Default::default(),
    });
    let mut options = AgentHubOptions::new(dir.path(), dir.path().join("data"), "dev");
    options.host_store = Some(hosts);
    options.remote_runner = Some(runner.clone());
    options.relay_provider = Some(relay.clone());
    options.mcp_backend = Some(Arc::new(EchoBackend));
    let module = AgentHubModule::new(options).unwrap();
    let (drop_first, drop_notice) = tokio::sync::oneshot::channel();
    let start_daemon = |stream, nonce: &'static str| async move {
        let (read, mut write) = tokio::io::split(stream);
        let mut read = BufReader::new(read);
        assert_eq!(recv_json(&mut read).await["role"], "mcp");
        send_json(
            &mut write,
            json!({"type":"hello","ok":true,"capabilities":["mcp.reverse.v1"]}),
        )
        .await;
        assert_eq!(recv_json(&mut read).await["type"], "mcp.register");
        send_json(
            &mut write,
            json!({"type":"mcp.registered","active":true,
                "proxySocketPath":format!("/tmp/runtime/{nonce}.sock"),
                "descriptorPath":format!("/tmp/runtime/mcp-proxies/{nonce}.json")
            }),
        )
        .await;
        (read, write)
    };
    let first_daemon = tokio::spawn(async move {
        let (_read, _write) = start_daemon(first_daemon, "first").await;
        drop_notice.await.unwrap();
    });
    let second_daemon = tokio::spawn(async move {
        let (mut read, _write) = start_daemon(second_daemon, "second").await;
        assert_eq!(recv_json(&mut read).await["type"], "mcp.unregister");
    });

    let params = json!({"hostId":"remote"});
    let enabled = rpc(&module, "agent-hub:remote-enable", params.clone()).await;
    assert_eq!(enabled["ok"], true);
    assert_eq!(
        enabled["snapshot"]["remoteHosts"][0]["descriptorPath"],
        "/tmp/runtime/mcp-proxies/first.json"
    );
    drop_first.send(()).unwrap();
    first_daemon.await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let status = rpc(&module, "agent-hub:status", Value::Null).await;
            if status["remoteHosts"][0]["descriptorPath"] == "/tmp/runtime/mcp-proxies/second.json"
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let disabled = rpc(&module, "agent-hub:remote-disable", params).await;
    assert_eq!(disabled["ok"], true);
    assert_eq!(
        disabled["snapshot"]["remoteHosts"][0]["relayState"],
        "disabled"
    );
    assert_eq!(disabled["snapshot"]["remoteHosts"][0]["enabled"], false);
    second_daemon.await.unwrap();

    let calls = runner.calls.lock().unwrap();
    let shims: Vec<_> = calls
        .iter()
        .filter(|request| request.args[2] == "moshi-agent-shim")
        .collect();
    assert_eq!(shims.len(), 2);
    for shim in shims {
        assert_eq!(
            &shim.args[3..6],
            ["/home/agent user", "dev", "/opt/moshi daemon"]
        );
        assert!(shim.args[6].contains("MOSHI_MCP_ENDPOINT=/tmp/runtime/mcp-proxies"));
        assert_eq!(shim.args[7], SCRIPT);
    }
    assert_eq!(
        relay
            .release_count
            .load(std::sync::atomic::Ordering::SeqCst),
        1
    );
}

#[cfg(unix)]
#[test]
fn instruction_follows_a_dangling_dotfile_link_to_create_its_destination() {
    use std::os::unix::fs::symlink;
    let dir = tempdir().unwrap();
    let alias = dir.path().join("AGENTS.md");
    let destination = dir.path().join("dotfiles/AGENTS.md");
    symlink("dotfiles/AGENTS.md", &alias).unwrap();
    assert!(
        edit_instruction_file(
            &alias,
            instruction("dev", "linked instruction", Placement::Top),
            InstructionEdit::Apply,
            false
        )
        .unwrap()
    );
    assert!(fs::symlink_metadata(&alias).unwrap().is_symlink());
    assert!(
        fs::read_to_string(destination)
            .unwrap()
            .contains("linked instruction")
    );
}

#[tokio::test]
async fn knowledge_skill_requires_explicit_remote_confirmation_before_ssh() {
    let runner = MockRunner::default();
    let asset = SkillAsset::from_tree(
        "preview",
        SkillSource::KbEntry {
            entry_id: "skills/preview".into(),
        },
        skill_files("Preview"),
    )
    .unwrap();
    let result =
        elo_agent_hub::skills::install_remote_skill(&runner, "remote", "dev", &asset, false, false)
            .await;
    assert_eq!(result.unwrap_err().message, "kb_entry_skill");
    assert!(runner.calls.lock().unwrap().is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn instructions_save_refreshes_remote_cache_and_sync_scope_applies_by_host_client() {
    let dir = tempdir().unwrap();
    let data = dir.path().join("data");
    let local_home = fs::canonicalize(dir.path()).unwrap().join("local-home");
    let remote_home = fs::canonicalize(dir.path()).unwrap().join("remote-home");
    fs::create_dir_all(&local_home).unwrap();
    fs::create_dir_all(&remote_home).unwrap();

    let host = ssh_host("remote", "192.0.2.10");
    let hosts = Arc::new(MockHosts::default());
    hosts.save_host(host.clone()).await.unwrap();
    let runner = Arc::new(MockRunner {
        shell_home: Some(remote_home.clone()),
        ..Default::default()
    });
    let mut options = AgentHubOptions::new(&local_home, data, "dev");
    options.host_store = Some(hosts);
    options.remote_runner = Some(runner);
    let module = AgentHubModule::new(options).unwrap();

    // 1. Initial probe with empty instructions caches `empty_source` on remote host.
    let probed = rpc(
        &module,
        "agent-hub:remote-probe",
        json!({"hostId": "remote"}),
    )
    .await;
    assert_eq!(probed["ok"], true);
    assert_eq!(
        probed["snapshot"]["remoteHosts"][0]["instructions"][0]["state"],
        "empty_source"
    );

    // 2. Saving global + per-(host, client) instructions immediately refreshes remote host cache.
    let saved = rpc(
        &module,
        "agent-hub:instructions-save",
        json!({
            "placement": "bottom",
            "common": "- global common rule",
            "byClient": { "claude": "- global claude rule" },
            "byHost": {},
            "byHostClient": {
                "remote": { "claude": "- host-245 claude rule" }
            }
        }),
    )
    .await;
    assert_eq!(saved["ok"], true);
    assert_eq!(
        saved["snapshot"]["remoteHosts"][0]["instructions"][0]["state"],
        "not_installed"
    );
    assert_eq!(
        saved["snapshot"]["remoteHosts"][0]["instructions"][1]["state"],
        "not_installed"
    );

    // 3. Syncing just remote host writes merged layers to remote_home and updates snapshot to installed.
    let synced_host = rpc(
        &module,
        "agent-hub:instructions-sync-scope",
        json!({"scope": "remote"}),
    )
    .await;
    assert_eq!(synced_host["ok"], true);
    assert_eq!(
        synced_host["snapshot"]["remoteHosts"][0]["instructions"][0]["state"],
        "installed"
    );
    assert_eq!(
        synced_host["snapshot"]["remoteHosts"][0]["instructions"][1]["state"],
        "installed"
    );
    let remote_claude = fs::read_to_string(remote_home.join(".claude/CLAUDE.md")).unwrap();
    assert!(remote_claude.contains("- global common rule"));
    assert!(remote_claude.contains("- global claude rule"));
    assert!(remote_claude.contains("- host-245 claude rule"));
    let remote_codex = fs::read_to_string(remote_home.join(".codex/AGENTS.md")).unwrap();
    assert!(remote_codex.contains("- global common rule"));
    assert!(!remote_codex.contains("- host-245 claude rule"));

    // 4. Syncing global also writes local default files without leaking host-245 overrides.
    let synced_global = rpc(
        &module,
        "agent-hub:instructions-sync-scope",
        json!({"scope": "global"}),
    )
    .await;
    assert_eq!(synced_global["ok"], true);
    let local_claude = fs::read_to_string(local_home.join(".claude/CLAUDE.md")).unwrap();
    assert!(local_claude.contains("- global common rule"));
    assert!(local_claude.contains("- global claude rule"));
    assert!(!local_claude.contains("- host-245 claude rule"));
}
