/**
 * The TypeScript declarations and the manifest JSON Schema must not drift
 * (#3401). `tsc --noEmit` checks every assertion below: each object shape has
 * the schema's property names and required properties, and each union has the
 * schema's enum or const values.
 */
import { describe, expect, it } from 'vitest';
import type { RoutineDayOfWeek } from '../routine-schedule';
import type { RoutineScheduleFields } from '../bot-turn-outcome';
import type {
  ByokPluginManifest,
  HostCapabilityDependency,
  PluginA2UiSlotBinding,
  PluginBuiltinSlotBinding,
  PluginCredentialBinding,
  PluginHttpToolsetDeclaration,
  PluginLogicalRuntime,
  PluginNshpkgSlotBinding,
  PluginReadOperationDeclaration,
  PluginReportDeclaration,
  PluginRequestShape,
  PluginRoutineDeclaration,
  PluginSchemaVersion,
  PluginSecretDeclaration,
  PluginSkillDeclaration,
  PluginStdioPermissions,
  PluginStdioToolsetDeclaration,
  PluginUiSlotName,
  PluginWriteOperationDeclaration,
  SupportedGenUiCatalogId,
} from '../plugin-manifest';
import { PLUGIN_MANIFEST_SCHEMA } from '../plugin-manifest-schema';

type Schema = typeof PLUGIN_MANIFEST_SCHEMA;
type Defs = Schema['$defs'];

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type KeysOfUnion<T> = T extends unknown ? keyof T : never;
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type RequiredKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? never : K }[keyof T];
type SchemaProperties<S> = S extends { readonly properties: infer P } ? keyof P : never;
type SchemaRequired<S> = S extends { readonly required: readonly (infer R)[] } ? R : never;
type EnumOf<S> = S extends { readonly enum: readonly (infer E)[] } ? E : never;
type ConstOf<S> = S extends { readonly const: infer C } ? C : never;
/** [same property names, same required properties] */
type Shape<T, S> = [Equal<keyof T, SchemaProperties<S>>, Equal<RequiredKeys<T>, SchemaRequired<S>>];
type Item<S> = S extends { readonly items: infer I } ? I : never;
type Props<S> = S extends { readonly properties: infer P } ? P : never;

type Stdio = Defs['StdioToolsetDeclaration'];
type Http = Defs['RemoteHttpToolsetDeclaration'];
type Read = Defs['ReadOperationDeclaration'];
type Write = Defs['WriteOperationDeclaration'];
type Placements = Props<Defs['CredentialBinding']>['placement']['oneOf'];
type Permissions = Props<Defs['StdioPermissions']>;
type Nshpkg = Defs['NshpkgSlotBinding'];
type Placement<In> = Extract<PluginCredentialBinding['placement'], { readonly in: In }>;

const shapes = {
  manifest: [true, true] satisfies Shape<ByokPluginManifest, Schema>,
  author: [true, true] satisfies Shape<NonNullable<ByokPluginManifest['author']>, Props<Schema>['author']>,
  engines: [true, true] satisfies Shape<ByokPluginManifest['engines'], Props<Schema>['engines']>,
  secret: [true, true] satisfies Shape<PluginSecretDeclaration, Defs['SecretDeclaration']>,
  credential: [true, true] satisfies Shape<PluginCredentialBinding, Defs['CredentialBinding']>,
  header: [true, true] satisfies Shape<Placement<'header'>, Placements[0]>,
  query: [true, true] satisfies Shape<Placement<'query'>, Placements[1]>,
  jsonBody: [true, true] satisfies Shape<Placement<'json-body'>, Placements[2]>,
  request: [true, true] satisfies Shape<PluginRequestShape, Defs['RequestShape']>,
  permissions: [true, true] satisfies Shape<PluginStdioPermissions, Defs['StdioPermissions']>,
  network: [true, true] satisfies Shape<NonNullable<PluginStdioPermissions['network']>, Permissions['network']>,
  filesystem: [true, true] satisfies Shape<NonNullable<PluginStdioPermissions['filesystem']>, Permissions['filesystem']>,
  limits: [true, true] satisfies Shape<NonNullable<PluginStdioPermissions['limits']>, Permissions['limits']>,
  stdio: [true, true] satisfies Shape<PluginStdioToolsetDeclaration, Stdio>,
  http: [true, true] satisfies Shape<PluginHttpToolsetDeclaration, Http>,
  httpAuth: [true, true] satisfies Shape<PluginHttpToolsetDeclaration['auth'], Props<Http>['auth']>,
  read: [true, true] satisfies Shape<PluginReadOperationDeclaration, Read>,
  write: [true, true] satisfies Shape<PluginWriteOperationDeclaration, Write>,
  confirmable: [true, true] satisfies Shape<PluginWriteOperationDeclaration['confirmable'], Props<Write>['confirmable']>,
  skill: [true, true] satisfies Shape<PluginSkillDeclaration, Defs['SkillDeclaration']>,
  report: [true, true] satisfies Shape<PluginReportDeclaration, Defs['ReportDeclaration']>,
  routine: [true, true] satisfies Shape<PluginRoutineDeclaration, Defs['RoutineDeclaration']>,
  a2ui: [true, true] satisfies Shape<PluginA2UiSlotBinding, Defs['A2UiSlotBinding']>,
  builtin: [true, true] satisfies Shape<PluginBuiltinSlotBinding, Defs['BuiltinSlotBinding']>,
  nshpkg: [true, true] satisfies Shape<PluginNshpkgSlotBinding, Nshpkg>,
  nshpkgCapabilities: [true, true] satisfies Shape<NonNullable<PluginNshpkgSlotBinding['capabilities']>, Props<Nshpkg>['capabilities']>,
  ui: [true, true] satisfies Shape<NonNullable<ByokPluginManifest['ui']>, Defs['UiDeclaration']>,
};

const values = {
  schemaVersion: true satisfies Equal<PluginSchemaVersion, ConstOf<Props<Schema>['schemaVersion']>>,
  dependencies: true satisfies Equal<HostCapabilityDependency, EnumOf<Defs['HostCapabilityDependency']>>,
  slots: true satisfies Equal<PluginUiSlotName, EnumOf<Defs['SlotName']>>,
  reportCatalogs: true satisfies Equal<SupportedGenUiCatalogId, EnumOf<Props<Defs['ReportDeclaration']>['catalogId']>>,
  slotCatalogs: true satisfies Equal<SupportedGenUiCatalogId, EnumOf<Props<Defs['A2UiSlotBinding']>['catalogId']>>,
  runtimes: true satisfies Equal<PluginLogicalRuntime, EnumOf<Props<Stdio>['runtime']>>,
  transports: true satisfies Equal<PluginStdioToolsetDeclaration['transport'] | PluginHttpToolsetDeclaration['transport'],
    ConstOf<Props<Stdio>['transport']> | ConstOf<Props<Http>['transport']>>,
  authKinds: true satisfies Equal<PluginHttpToolsetDeclaration['auth']['kind'], EnumOf<Props<Props<Http>['auth']>['kind']>>,
  placementIns: true satisfies Equal<PluginCredentialBinding['placement']['in'],
    ConstOf<Props<Placements[0]>['in']> | ConstOf<Props<Placements[1]>['in']> | ConstOf<Props<Placements[2]>['in']>>,
  methods: true satisfies Equal<PluginRequestShape['methods'][number], EnumOf<Item<Props<Defs['RequestShape']>['methods']>>>,
  pluginData: true satisfies Equal<NonNullable<NonNullable<PluginStdioPermissions['filesystem']>['pluginData']>, EnumOf<Props<Permissions['filesystem']>['pluginData']>>,
  taskWorkspace: true satisfies Equal<NonNullable<NonNullable<PluginStdioPermissions['filesystem']>['taskWorkspace']>, EnumOf<Props<Permissions['filesystem']>['taskWorkspace']>>,
  effects: true satisfies Equal<PluginReadOperationDeclaration['effect'] | PluginWriteOperationDeclaration['effect'],
    ConstOf<Props<Read>['effect']> | ConstOf<Props<Write>['effect']>>,
  risks: true satisfies Equal<PluginWriteOperationDeclaration['confirmable']['risk'], EnumOf<Props<Props<Write>['confirmable']>['risk']>>,
  recoveries: true satisfies Equal<PluginWriteOperationDeclaration['confirmable']['recovery'], EnumOf<Props<Props<Write>['confirmable']>['recovery']>>,
  modes: true satisfies Equal<PluginA2UiSlotBinding['mode'] | PluginBuiltinSlotBinding['mode'] | PluginNshpkgSlotBinding['mode'],
    ConstOf<Props<Defs['A2UiSlotBinding']>['mode']> | ConstOf<Props<Defs['BuiltinSlotBinding']>['mode']> | ConstOf<Props<Nshpkg>['mode']>>,
  builtinSlot: true satisfies Equal<PluginBuiltinSlotBinding['slot'], ConstOf<Props<Defs['BuiltinSlotBinding']>['slot']>>,
  widgets: true satisfies Equal<PluginBuiltinSlotBinding['widget'], EnumOf<Props<Defs['BuiltinSlotBinding']>['widget']>>,
  nshpkgSlots: true satisfies Equal<PluginNshpkgSlotBinding['slot'], EnumOf<Props<Nshpkg>['slot']>>,
  nshpkgHostCapabilities: true satisfies Equal<NonNullable<NonNullable<PluginNshpkgSlotBinding['capabilities']>['host']>[number],
    EnumOf<Item<Props<Props<Nshpkg>['capabilities']>['host']>>>,
  scheduleFields: true satisfies Equal<KeysOfUnion<RoutineScheduleFields>, SchemaProperties<Defs['RoutineSchedule']>>,
  days: true satisfies Equal<RoutineDayOfWeek, EnumOf<Item<Props<Defs['RoutineSchedule']>['daysOfWeek']>>>,
};

describe('plugin manifest declarations', () => {
  it('match the JSON Schema (checked by tsc --noEmit)', () => {
    expect(Object.values(shapes).every(([names, required]) => names && required)).toBe(true);
    expect(Object.values(values).every(Boolean)).toBe(true);
  });
});
