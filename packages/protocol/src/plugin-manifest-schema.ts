/**
 * The authoritative `byok.plugin.json` JSON Schema (Draft 2020-12), as the
 * manifest proposal §5 defines it (#3401). `parsePluginManifest`
 * (plugin-manifest.ts) validates every manifest against this document, and a
 * type-level test keeps the TypeScript declarations equal to it, so the two
 * cannot drift. Not a package entry: the entry exports it as
 * `PLUGIN_MANIFEST_JSON_SCHEMA`.
 */
export const PLUGIN_MANIFEST_SCHEMA = {
  '$schema': 'https://json-schema.org/draft/2020-12/schema',
  '$id': 'https://byok-sdk.io/schemas/byok.plugin.schema.json',
  title: 'ByokVerticalPluginManifest',
  'x-byok-schemaVersion': 1,
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'id', 'name', 'version', 'engines'],
  properties: {
    '$schema': { type: 'string' },
    schemaVersion: { const: '1.0' },
    id: { '$ref': '#/$defs/PluginId' },
    name: { type: 'string', minLength: 1, maxLength: 128, pattern: '^\\S(?:.*\\S)?$' },
    version: { '$ref': '#/$defs/SemVer' },
    description: { type: 'string', minLength: 1, maxLength: 512 },
    author: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 128 },
        url: { type: 'string', format: 'uri', pattern: '^https://' },
        publicKeyFingerprint: { type: 'string', pattern: '^ed25519:[0-9a-f]{64}$' },
      },
    },
    engines: {
      type: 'object',
      additionalProperties: false,
      required: ['byok'],
      properties: { byok: { '$ref': '#/$defs/SemVerRange' }, nshRuntime: { '$ref': '#/$defs/SemVerRange' } },
    },
    requires: { type: 'array', uniqueItems: true, maxItems: 16, items: { '$ref': '#/$defs/HostCapabilityDependency' } },
    optionalRequires: {
      type: 'array',
      uniqueItems: true,
      maxItems: 16,
      items: { '$ref': '#/$defs/HostCapabilityDependency' },
    },
    secrets: { type: 'array', maxItems: 16, items: { '$ref': '#/$defs/SecretDeclaration' } },
    toolsets: { type: 'array', maxItems: 8, items: { '$ref': '#/$defs/ToolsetDeclaration' } },
    operations: { type: 'array', maxItems: 64, items: { '$ref': '#/$defs/OperationDeclaration' } },
    skills: { type: 'array', maxItems: 16, items: { '$ref': '#/$defs/SkillDeclaration' } },
    reports: { type: 'array', maxItems: 16, items: { '$ref': '#/$defs/ReportDeclaration' } },
    routines: { type: 'array', maxItems: 8, items: { '$ref': '#/$defs/RoutineDeclaration' } },
    ui: { '$ref': '#/$defs/UiDeclaration' },
  },
  '$defs': {
    LogicalId: { type: 'string', minLength: 1, maxLength: 32, pattern: '^[a-z0-9]+(?:[_-][a-z0-9]+)*$' },
    PluginId: {
      type: 'string',
      minLength: 3,
      maxLength: 48,
      pattern: '^(?!(?:byok|host|system|watch|k8|rule|bot|remote)(?:[._-]|$))[a-z0-9]+(?:[_-][a-z0-9]+)*(?:\\.[a-z0-9]+(?:[_-][a-z0-9]+)*){1,7}$',
    },
    SemVer: {
      type: 'string',
      maxLength: 64,
      pattern: '^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$',
    },
    SemVerRange: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[0-9A-Za-z.<>=~^* -]+$' },
    SafeRelativePath: {
      type: 'string',
      minLength: 3,
      maxLength: 240,
      pattern: '^\\./(?!(?:.*/)?(?:\\.|\\.\\.|CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:/|\\.|$))(?!.*//)(?!.*\\\\)[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$',
    },
    HttpsHostPattern: {
      type: 'string',
      minLength: 1,
      maxLength: 253,
      pattern: '^(?:\\*\\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$',
    },
    EnvVarName: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      pattern: '^(?!(?:PATH|HOME|USERPROFILE|NODE_OPTIONS|LD_PRELOAD|DYLD_[A-Z0-9_]*|BYOK_[A-Z0-9_]*)$)[A-Z][A-Z0-9_]*$',
    },
    HostCapabilityDependency: {
      type: 'string',
      enum: [
        'secretStore',
        'mcpHub',
        'skillSelection',
        'routines',
        'genUi',
        'dynamicNshpkgUi',
        'runtime.byokNode',
        'runtime.byokNodeTs',
        'runtime.uvPython',
        'officeEditors.excel',
        'officeEditors.word',
        'officeEditors.pdf',
      ],
    },
    SecretDeclaration: {
      type: 'object',
      additionalProperties: false,
      required: ['key', 'title'],
      properties: {
        key: { '$ref': '#/$defs/EnvVarName' },
        title: { type: 'string', minLength: 1, maxLength: 128 },
        description: { type: 'string', maxLength: 256 },
        required: { type: 'boolean', default: true },
      },
    },
    CredentialBinding: {
      type: 'object',
      additionalProperties: false,
      required: ['secret', 'host', 'placement'],
      properties: {
        secret: { '$ref': '#/$defs/EnvVarName' },
        host: { '$ref': '#/$defs/HttpsHostPattern' },
        placement: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['in', 'name'],
              properties: {
                in: { const: 'header' },
                name: { type: 'string', pattern: '^[A-Za-z0-9-]{1,64}$' },
                prefix: { type: 'string', maxLength: 32 },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['in', 'name'],
              properties: { in: { const: 'query' }, name: { type: 'string', pattern: '^[A-Za-z0-9_.-]{1,64}$' } },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['in', 'pointer'],
              properties: {
                in: { const: 'json-body' },
                pointer: { type: 'string', maxLength: 128, pattern: '^(?:/[A-Za-z0-9_.-]+)+$' },
              },
            },
          ],
        },
      },
    },
    RequestShape: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'methods', 'pathPrefix'],
      properties: {
        host: { '$ref': '#/$defs/HttpsHostPattern' },
        methods: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: ['GET', 'HEAD', 'POST'] } },
        pathPrefix: { type: 'string', maxLength: 256, pattern: '^/' },
      },
    },
    RoutineSchedule: {
      type: 'object',
      additionalProperties: false,
      required: ['minute', 'hour', 'tz'],
      properties: {
        minute: { type: 'integer', minimum: 0, maximum: 59 },
        hour: { type: 'integer', minimum: 0, maximum: 23 },
        daysOfWeek: {
          type: 'array',
          minItems: 1,
          maxItems: 7,
          uniqueItems: true,
          items: { enum: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] },
        },
        dayOfMonth: { type: 'integer', minimum: 1, maximum: 31 },
        month: { type: 'integer', minimum: 1, maximum: 12 },
        tz: { type: 'string', minLength: 1, maxLength: 64 },
      },
      not: { required: ['daysOfWeek', 'dayOfMonth'] },
      dependentRequired: { month: ['dayOfMonth'] },
    },
    StdioPermissions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        network: {
          type: 'object',
          additionalProperties: false,
          properties: {
            hosts: { type: 'array', uniqueItems: true, maxItems: 16, items: { '$ref': '#/$defs/HttpsHostPattern' } },
          },
        },
        filesystem: {
          type: 'object',
          additionalProperties: false,
          properties: {
            pluginData: { type: 'string', enum: ['none', 'read', 'read-write'], default: 'none' },
            taskWorkspace: { type: 'string', enum: ['none', 'read', 'read-write'], default: 'none' },
          },
        },
        limits: {
          type: 'object',
          additionalProperties: false,
          properties: {
            maxMemoryMb: { type: 'integer', minimum: 32, maximum: 1024, default: 256 },
            callTimeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, default: 30000 },
          },
        },
      },
    },
    StdioToolsetDeclaration: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'transport', 'runtime', 'entry'],
      properties: {
        id: { '$ref': '#/$defs/LogicalId' },
        label: { type: 'string', minLength: 1, maxLength: 128 },
        transport: { const: 'stdio' },
        runtime: { type: 'string', enum: ['byok-node', 'byok-node-ts', 'uv-python'] },
        entry: { '$ref': '#/$defs/SafeRelativePath' },
        permissions: { '$ref': '#/$defs/StdioPermissions' },
        credentials: { type: 'array', maxItems: 16, items: { '$ref': '#/$defs/CredentialBinding' } },
      },
      allOf: [
        {
          if: { properties: { runtime: { const: 'byok-node' } } },
          then: { properties: { entry: { pattern: '\\.mjs$' } } },
        },
        {
          if: { properties: { runtime: { const: 'byok-node-ts' } } },
          then: { properties: { entry: { pattern: '\\.(?:ts|mts)$' } } },
        },
        {
          if: { properties: { runtime: { const: 'uv-python' } } },
          then: { properties: { entry: { pattern: '\\.py$' } } },
        },
      ],
    },
    RemoteHttpToolsetDeclaration: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'transport', 'url', 'auth'],
      properties: {
        id: { '$ref': '#/$defs/LogicalId' },
        label: { type: 'string', minLength: 1, maxLength: 128 },
        transport: { const: 'http' },
        url: {
          type: 'string',
          maxLength: 512,
          pattern: '^(?:https://[a-z0-9.-]+(?::\\d{1,5})?(?:/.*)?|http://(?:127\\.0\\.0\\.1|localhost):\\d{1,5}(?:/.*)?)$',
        },
        auth: {
          type: 'object',
          additionalProperties: false,
          required: ['kind'],
          properties: {
            kind: { type: 'string', enum: ['none', 'oauth-dcr', 'bearer-secret'] },
            secretKey: { '$ref': '#/$defs/EnvVarName' },
          },
          if: { properties: { kind: { const: 'bearer-secret' } } },
          then: { required: ['secretKey'] },
        },
      },
    },
    ToolsetDeclaration: {
      oneOf: [{ '$ref': '#/$defs/StdioToolsetDeclaration' }, { '$ref': '#/$defs/RemoteHttpToolsetDeclaration' }],
    },
    ReadOperationDeclaration: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'toolset', 'tool', 'description', 'inputSchema', 'effect'],
      properties: {
        id: { '$ref': '#/$defs/LogicalId' },
        toolset: { '$ref': '#/$defs/LogicalId' },
        tool: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_.-]+$' },
        description: { type: 'string', minLength: 1, maxLength: 1024 },
        inputSchema: { '$ref': '#/$defs/ToolInputSchema' },
        effect: { const: 'read' },
        label: { type: 'string', minLength: 1, maxLength: 128 },
        scopeSummary: { type: 'string', maxLength: 512 },
        snapshotSource: { type: 'boolean', default: false },
        requests: { type: 'array', maxItems: 8, items: { '$ref': '#/$defs/RequestShape' } },
      },
    },
    WriteOperationDeclaration: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'toolset', 'tool', 'description', 'inputSchema', 'effect', 'confirmable'],
      properties: {
        id: { '$ref': '#/$defs/LogicalId' },
        toolset: { '$ref': '#/$defs/LogicalId' },
        tool: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_.-]+$' },
        description: { type: 'string', minLength: 1, maxLength: 1024 },
        inputSchema: { '$ref': '#/$defs/ToolInputSchema' },
        effect: { const: 'write' },
        confirmable: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'risk', 'recovery'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 128 },
            risk: { type: 'string', enum: ['low', 'medium', 'high'] },
            recovery: { type: 'string', enum: ['confirm', 'read-back'] },
            idempotencyKeyField: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z_][A-Za-z0-9_]*$' },
            readbackOperationId: { '$ref': '#/$defs/LogicalId' },
          },
          if: { properties: { recovery: { const: 'read-back' } } },
          then: { required: ['idempotencyKeyField', 'readbackOperationId'] },
        },
      },
    },
    ToolInputSchema: {
      description: 'Root of an MCP tool input schema. Stage 1 checks the full document with checkResultSchema.',
      type: 'object',
      required: ['type'],
      properties: { type: { const: 'object' } },
    },
    OperationDeclaration: {
      oneOf: [{ '$ref': '#/$defs/ReadOperationDeclaration' }, { '$ref': '#/$defs/WriteOperationDeclaration' }],
    },
    SkillDeclaration: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'path'],
      properties: {
        id: { '$ref': '#/$defs/LogicalId' },
        path: { '$ref': '#/$defs/SafeRelativePath' },
        defaultForPluginRoutines: { type: 'boolean', default: true },
      },
    },
    ReportDeclaration: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'catalogId', 'component'],
      properties: {
        kind: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$' },
        catalogId: {
          type: 'string',
          enum: [
            'aimpact-inc/gen-ui/standard/v1',
            'aimpact-inc/byok/data/v1',
            'aimpact-inc/fin-ui/finance/v1',
            'aimpact-inc/nsh-dev-ui/dev/v1',
          ],
        },
        component: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Z][A-Za-z0-9]*$' },
        label: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
    RoutineDeclaration: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'title', 'schedule', 'prompt'],
      properties: {
        id: { '$ref': '#/$defs/LogicalId' },
        title: { type: 'string', minLength: 1, maxLength: 128 },
        schedule: { '$ref': '#/$defs/RoutineSchedule' },
        prompt: { type: 'string', minLength: 1, maxLength: 4000 },
        requiredSkills: { type: 'array', uniqueItems: true, maxItems: 16, items: { '$ref': '#/$defs/LogicalId' } },
      },
    },
    SlotName: {
      type: 'string',
      enum: [
        'plugin.settings',
        'session.header.actions',
        'composer.toolbar',
        'chat.toolview',
        'workspace.panel',
        'sidebar.nav',
        'shell.overlay',
      ],
    },
    A2UiSlotBinding: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'slot', 'mode'],
      properties: {
        id: { '$ref': '#/$defs/LogicalId' },
        slot: { '$ref': '#/$defs/SlotName' },
        title: { type: 'string', minLength: 1, maxLength: 128 },
        mode: { const: 'a2ui' },
        whenOperation: { '$ref': '#/$defs/LogicalId' },
        surfaceId: { '$ref': '#/$defs/LogicalId' },
        catalogId: {
          type: 'string',
          enum: [
            'aimpact-inc/gen-ui/standard/v1',
            'aimpact-inc/byok/data/v1',
            'aimpact-inc/fin-ui/finance/v1',
            'aimpact-inc/nsh-dev-ui/dev/v1',
          ],
        },
        component: { type: 'string', pattern: '^[A-Z][A-Za-z0-9]*$' },
        propsPointer: { type: 'string', maxLength: 128, pattern: '^(?:/[A-Za-z0-9_.-]+)*$' },
      },
      anyOf: [{ required: ['surfaceId'] }, { required: ['catalogId', 'component'] }],
    },
    BuiltinSlotBinding: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'slot', 'mode', 'widget', 'whenArtifactMime'],
      properties: {
        id: { '$ref': '#/$defs/LogicalId' },
        slot: { const: 'workspace.panel' },
        title: { type: 'string', minLength: 1, maxLength: 128 },
        mode: { const: 'builtin' },
        whenArtifactMime: {
          type: 'string',
          minLength: 3,
          maxLength: 128,
          pattern: '^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$',
        },
        widget: { type: 'string', enum: ['officers/excelrs-nsh', 'officers/wordrs-nsh', 'officers/pdfrs-nsh'] },
      },
    },
    NshpkgSlotBinding: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'slot', 'title', 'mode', 'entry', 'entryView'],
      properties: {
        id: { '$ref': '#/$defs/LogicalId' },
        slot: { type: 'string', enum: ['workspace.panel', 'sidebar.nav'] },
        title: { type: 'string', minLength: 1, maxLength: 128 },
        mode: { const: 'nshpkg' },
        entry: { '$ref': '#/$defs/SafeRelativePath', pattern: '\\.tsx$' },
        entryView: { type: 'string', pattern: '^[A-Z][A-Za-z0-9]*$' },
        capabilities: {
          type: 'object',
          additionalProperties: false,
          properties: {
            host: {
              type: 'array',
              uniqueItems: true,
              items: {
                type: 'string',
                enum: ['byok.slot.readState', 'byok.slot.dispatchIntent', 'byok.artifact.open'],
              },
            },
          },
        },
      },
    },
    UiDeclaration: {
      type: 'object',
      additionalProperties: false,
      properties: {
        activationWizard: { type: 'boolean', default: false },
        surfacesPath: { '$ref': '#/$defs/SafeRelativePath', pattern: '\\.a2ui\\.json$' },
        slots: {
          type: 'array',
          maxItems: 16,
          items: {
            oneOf: [
              { '$ref': '#/$defs/A2UiSlotBinding' },
              { '$ref': '#/$defs/BuiltinSlotBinding' },
              { '$ref': '#/$defs/NshpkgSlotBinding' },
            ],
          },
        },
      },
    },
  },
} as const;
