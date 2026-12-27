use byok_shell::{
    BridgeContract, ContractError, DEFAULT_KEEP_AWAKE_WHO, EXPECTED_BRIDGE_VERSION,
    EXPECTED_SCHEMA_VERSION, HANDLED_MAIN_METHODS, PRODUCT_ID, PRODUCT_NAME,
};

const NSH_APP_CONFIG_JSON: &str = include_str!("../../../nsh-app/nsh.json");

const VALID_CONTRACT_JSON: &str =
    include_str!("../../../src/bridge/bridge-contract.json");

#[test]
fn embedded_bridge_contract_loads_and_matches_expected_versions() {
    let contract = BridgeContract::load().expect("embedded bridge-contract.json must load cleanly");

    assert_eq!(contract.schema_version, EXPECTED_SCHEMA_VERSION);
    assert_eq!(contract.bridge_version, EXPECTED_BRIDGE_VERSION);
    assert!(!HANDLED_MAIN_METHODS.contains(&"settings.loginItem"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"settings.setLoginItem"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"shell.pickFile"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"shell.pickFolder"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"shell.openMemory"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"shell.saveFile"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"shell.print"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"shell.openPage"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"shell.savePage"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"shell.computerAccess"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"shell.requestComputerAccess"));
    assert!(!HANDLED_MAIN_METHODS.contains(&"shell.openVoiceSettings"));
    let mut expected_main_methods: Vec<&str> = vec!["settings.loginItem", "settings.setLoginItem"];
    expected_main_methods.extend_from_slice(HANDLED_MAIN_METHODS);
    expected_main_methods.extend_from_slice(&["shell.pickFile", "shell.pickFolder", "shell.openMemory", "shell.saveFile", "shell.print", "shell.openPage", "shell.savePage", "shell.computerAccess", "shell.requestComputerAccess", "shell.openVoiceSettings"]);
    assert_eq!(
        expected_main_methods.as_slice(),
        contract
            .main_methods
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .as_slice()
    );

    assert!(contract.allows_shell_to_host_method("keys.profilesChanged"));
    assert!(contract.allows_host_method("keys.profilesChanged"));
    assert!(!contract.allows_renderer_method("keys.profilesChanged"));
    assert!(!contract.allows_renderer_forwarded_host_method("keys.profilesChanged"));
    assert!(!contract.is_main_method("keys.profilesChanged"));
    // #2704: main asks the Host for a Bot's MEMORY.md path; the renderer cannot.
    assert!(contract.allows_shell_to_host_method("bot.memoryFile"));
    assert!(!contract.allows_renderer_forwarded_host_method("bot.memoryFile"));
    assert!(!contract.allows_renderer_forwarded_host_method("shell.openMemory"));
    // ADR-0070 D5: main asks the Host for a page version's shell file; the renderer passes only PageRef.
    assert!(contract.allows_shell_to_host_method("bot.pageFile"));
    assert!(contract.allows_host_method("bot.pageFile"));
    assert!(!contract.allows_renderer_method("bot.pageFile"));
    assert!(!contract.allows_renderer_forwarded_host_method("bot.pageFile"));
    assert!(!contract.allows_renderer_forwarded_host_method("shell.openPage"));
    assert!(!contract.allows_renderer_forwarded_host_method("shell.savePage"));
    assert!(contract.allows_renderer_forwarded_host_method("status"));
    assert!(contract.allows_renderer_forwarded_host_method("board.view"));
    assert!(contract.allows_renderer_forwarded_host_method("bot.memory"));
    assert!(contract.allows_renderer_forwarded_host_method("routine.setLifecycle"));
    for method in ["extension.dryRun", "routine.dryRun", "routine.grants", "routine.setGrant"] {
        assert!(contract.allows_renderer_forwarded_host_method(method), "{method} must reach the Host");
    }
    assert!(contract.allows_renderer_forwarded_host_method("channel.post"));
    assert!(!contract.allows_renderer_forwarded_host_method("room.send"));
    assert!(contract.allows_renderer_forwarded_host_method("bot.setAutonomy"));
    assert!(contract.allows_renderer_forwarded_host_method("bot.linkFolder"));
    assert!(contract.allows_renderer_forwarded_host_method("bot.addFile"));
    for method in ["bot.library", "thread.cancelCard", "effects.settings", "effects.setEnabled", "effects.retryInstall", "effects.closeSession", "effects.shot", "watch.deleteSecret"] {
        assert!(contract.allows_renderer_forwarded_host_method(method), "{method} must reach the Host");
    }
    assert!(!contract.allows_renderer_forwarded_host_method("thread.react"));
    assert!(!contract.allows_renderer_forwarded_host_method("keys.submit"));
    assert!(!contract.allows_renderer_forwarded_host_method("shell.pickFolder"));

    for cmd in [
        contract.host_commands.custody.as_str(),
        contract.host_commands.start_fresh.as_str(),
        contract.host_commands.snapshot.as_str(),
        contract.host_commands.snapshot_status.as_str(),
        contract.host_commands.restore.as_str(),
    ] {
        assert!(!cmd.trim().is_empty(), "host command must not be empty");
    }
}

#[test]
fn contract_parser_fails_closed_on_version_schema_and_invariant_drift() {
    let valid = VALID_CONTRACT_JSON.replace("\r\n", "\n");

    let wrong_schema = valid.replace("\"schemaVersion\": 3", "\"schemaVersion\": 2");
    assert_ne!(wrong_schema, valid);
    assert_eq!(
        BridgeContract::parse_str(&wrong_schema),
        Err(ContractError::UnsupportedSchemaVersion {
            expected: EXPECTED_SCHEMA_VERSION,
            actual: 2,
        })
    );

    for version in [EXPECTED_BRIDGE_VERSION - 1, EXPECTED_BRIDGE_VERSION + 1] {
        let wrong_bridge = valid.replace(
            &format!("\"bridgeVersion\": {}", EXPECTED_BRIDGE_VERSION),
            &format!("\"bridgeVersion\": {version}"),
        );
        assert_ne!(wrong_bridge, valid);
        assert_eq!(
            BridgeContract::parse_str(&wrong_bridge),
            Err(ContractError::UnsupportedBridgeVersion {
                expected: EXPECTED_BRIDGE_VERSION,
                actual: version,
            })
        );
    }

    let unknown_field = format!("{{\"unexpected\":true,{}}}", &valid.trim_start()[1..]);
    assert!(matches!(BridgeContract::parse_str(&unknown_field), Err(ContractError::Parse(_))));

    let missing_field = valid.replace("\"shellToHostMethods\": [\n    \"bot.memoryFile\",\n    \"bot.pageFile\",\n    \"keys.profilesChanged\"\n  ],\n", "");
    assert_ne!(missing_field, valid);
    assert!(matches!(BridgeContract::parse_str(&missing_field), Err(ContractError::Parse(_))));

    let exposed_shell_to_host = valid.replace(
        "\"rendererMethods\": [\n    \"status\",",
        "\"rendererMethods\": [\n    \"status\",\n    \"keys.profilesChanged\",",
    );
    assert_ne!(exposed_shell_to_host, valid);
    assert!(matches!(
        BridgeContract::parse_str(&exposed_shell_to_host),
        Err(ContractError::InvariantViolation(_))
    ));

    let missing_status_from_renderer = valid.replace("\"rendererMethods\": [\n    \"status\",\n", "\"rendererMethods\": [\n");
    assert_ne!(missing_status_from_renderer, valid);
    assert_eq!(
        BridgeContract::parse_str(&missing_status_from_renderer),
        Err(ContractError::InvariantViolation(
            "rendererMethods must include status"
        ))
    );

    let extra_core = valid.replace("\"shutdown\"", "\"shutdown\",\n    \"extraCore\"");
    assert_ne!(extra_core, valid);
    assert_eq!(
        BridgeContract::parse_str(&extra_core),
        Err(ContractError::InvariantViolation(
            "coreMethods must contain exactly hello, status, and shutdown"
        ))
    );
}

#[test]
fn product_identity_matches_the_app_and_host() {
    let app: serde_json::Value =
        serde_json::from_str(NSH_APP_CONFIG_JSON).expect("nsh.json must parse");
    let expected_name = app["name"].as_str().expect("nsh.json name");
    let expected_id = brand::product_id(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .as_path(),
    );
    assert_eq!(PRODUCT_NAME, expected_name);
    assert_eq!(PRODUCT_ID, expected_id);
    assert_eq!(DEFAULT_KEEP_AWAKE_WHO, PRODUCT_ID);
}

#[path = "../src/brand.rs"]
mod brand;

#[test]
fn a_fork_can_keep_its_store_id_when_the_bundle_suffix_differs() {
    let app = std::env::temp_dir().join(format!("byok-brand-{}", std::process::id()));
    std::fs::create_dir_all(app.join("nsh-app")).unwrap();
    std::fs::write(
        app.join("nsh-app/nsh.json"),
        r#"{"id":"com.example.desktop","name":"Example"}"#,
    )
    .unwrap();
    std::fs::write(
        app.join("brand.config.ts"),
        "const slug: string = 'example'; export default { productId: slug + '-desktop' };",
    )
    .unwrap();
    let id = brand::product_id(&app);
    std::fs::remove_dir_all(app).unwrap();
    assert_eq!(id, "example-desktop");
}
