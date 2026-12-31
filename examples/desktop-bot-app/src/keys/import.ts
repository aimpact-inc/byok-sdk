/**
 * What an import offers (ADR-0071): each cc-switch provider and each Magpie model, as the keys change that would add it,
 * or the reason it cannot come in. Pure, so the renderer shows exactly what custody will be asked to store.
 */
import type { ProviderStatus } from '../custody/protocol.ts';
import { MODEL_PROVIDER_VENDOR_IDS, type ModelProviderVendorId } from '@byok-sdk/runtime/provider-profile';
import {
  type ModelRouteChange,
  type ModelRouteContext,
  type ModelRouteDraft,
  type ModelRouteModelChoice,
  applyModelRouteChange,
  createModelRouteDraft,
  modelRouteContext,
  modelRouteSubmission,
  modelRouteView,
} from './model-route.ts';
import { MODEL_PROVIDER_VENDORS } from './provider-catalog.ts';
import type { ProviderWrite } from '../custody/protocol.ts';
import type { CcSwitchProvider, MagpieGateway, MagpieModel } from './import-sources.ts';

/**
 * Why a found provider cannot come in: it is already here, it is the AI's own sign-in, it holds no key, or it does not
 * say which model it runs.
 */
export type ImportBlock = 'added' | 'sign_in' | 'no_key' | 'no_model';

export interface ImportOffer {
  /** `cc:<app>:<id>` or `magpie:<model>`. */
  readonly key: string;
  readonly name: string;
  /** The server's host name, shown under the name; `null` for a sign-in. */
  readonly host: string | null;
  readonly model: string | null;
  /** The change that adds it, or why it cannot be added. */
  readonly outcome: { readonly change: ProviderWrite } | { readonly blocked: ImportBlock };
}

/** Limits a model without its own get when nobody says: what most current chat models take. */
const DEFAULT_CONTEXT = 128_000;
const DEFAULT_OUTPUT = 16_384;
/** A placeholder that only lets validation pass for an imported profile; custody stores the real key, read from the source. */
const KEY_FROM_SOURCE = 'imported-by-custody';

const hostOf = (url: string | null): string | null => (url === null ? null : URL.parse(url)?.hostname.toLowerCase() ?? null);

/** The catalog vendor at the same host, so the profile gets the catalog's models and limits; else a `custom` endpoint. */
function vendorAt(host: string): ModelProviderVendorId | undefined {
  return MODEL_PROVIDER_VENDOR_IDS.find((id) => hostOf(MODEL_PROVIDER_VENDORS[id].base_url) === host);
}

/** Ids already stored, and those handed out in this offer, so two imports never upsert one profile. */
class Refs {
  readonly #taken: Set<string>;
  constructor(statuses: readonly ProviderStatus[]) {
    this.#taken = new Set(statuses.map((status) => status.profile_ref));
  }
  next(base: string): string {
    const stem = base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'imported';
    let ref = stem;
    for (let n = 2; this.#taken.has(ref); n += 1) ref = `${stem}-${n}`;
    this.#taken.add(ref);
    return ref;
  }
}

/** Already here: a stored profile at the same host running the same model. */
function stored(statuses: readonly ProviderStatus[], host: string, model: string): boolean {
  return statuses.some((status) => hostOf(status.base_url) === host && status.model.toLowerCase() === model.toLowerCase());
}

function apply(draft: ModelRouteDraft, context: ModelRouteContext, ...changes: ModelRouteChange[]): ModelRouteDraft {
  return changes.reduce((next, change) => applyModelRouteChange(next, change, context), draft);
}

/** The draft's model: the catalog's entry when it lists this id (any case), else the id with stated or default limits. */
function withModel(draft: ModelRouteDraft, context: ModelRouteContext, model: string, limits: Partial<MagpieModel>): ModelRouteDraft {
  const choices = (modelRouteView(draft, context).fields.find((field) => field.field === 'model')?.choices ?? []) as readonly ModelRouteModelChoice[];
  const listed = choices.find((choice) => choice.value.toLowerCase() === model.toLowerCase() && choice.status === 'representable');
  if (listed !== undefined) return apply(draft, context, { field: 'model', value: listed.value, api: listed.api });
  const manual = apply(draft, context, { field: 'model', value: model }, {
    field: 'pi_model',
    value: {
      contextWindow: limits.contextWindow ?? DEFAULT_CONTEXT,
      maxTokens: Math.min(limits.maxTokens ?? DEFAULT_OUTPUT, limits.contextWindow ?? DEFAULT_CONTEXT),
      reasoning: limits.reasoning ?? false,
      // An endpoint the catalog does not know gets the plainest OpenAI wire every compatible server takes.
      compat: draft.adapter === 'anthropic' ? {} : {
        supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: limits.reasoning ?? false,
        supportsUsageInStreaming: true, maxTokensField: 'max_tokens',
      },
    },
  }, { field: 'capabilities', value: limits.images === true ? ['image-input'] : [] });
  const levels = (modelRouteView(manual, context).fields.find((field) => field.field === 'thinking_level')?.choices ?? []).map((choice) => choice.value);
  const level = levels.includes('medium') ? 'medium' : levels[0];
  return level === undefined ? manual : apply(manual, context, { field: 'thinking_level', value: level as never });
}

interface Endpoint {
  readonly ref: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly adapter: 'anthropic' | 'openai_compatible';
  /** `none` for a gateway that takes no key. */
  readonly keyed: boolean;
  readonly model: string;
  readonly limits?: Partial<MagpieModel>;
}

/** The `configure` change for an endpoint, or `null` when the draft does not validate. */
function configuration(endpoint: Endpoint): Extract<ProviderWrite, { op: 'configure' }>['configuration'] | null {
  const context = modelRouteContext();
  const host = hostOf(endpoint.baseUrl)!;
  const vendor = vendorAt(host);
  let draft = apply(createModelRouteDraft(context), context,
    { field: 'profile_ref', value: endpoint.ref }, { field: 'display_name', value: endpoint.name.slice(0, 100) });
  draft = vendor !== undefined && endpoint.keyed
    ? apply(draft, context, { field: 'provider_kind', value: vendor })
    : apply(draft, context, { field: 'provider_kind', value: 'custom' }, { field: 'adapter', value: endpoint.adapter },
      { field: 'auth_mode', value: !endpoint.keyed ? 'none' : endpoint.adapter === 'anthropic' ? 'x_api_key' : 'bearer' },
      { field: 'base_url', value: endpoint.baseUrl });
  draft = withModel(draft, context, endpoint.model, endpoint.limits ?? {});
  if (endpoint.keyed) draft = apply(draft, context, { field: 'secret', value: { replace: KEY_FROM_SOURCE } });
  const submission = modelRouteSubmission(draft, context);
  if (!submission.ok) return null;
  const { kind: _kind, ...profile } = submission.profile;
  // A profile added beside others does not take over as the default AI; the owner picks that on the AI accounts page.
  return { ...profile, enabled: false } as Extract<ProviderWrite, { op: 'configure' }>['configuration'];
}

/** What each cc-switch Claude Code and Codex provider would bring. */
export function ccSwitchOffers(providers: readonly CcSwitchProvider[], statuses: readonly ProviderStatus[]): ImportOffer[] {
  const refs = new Refs(statuses);
  return providers.map((provider): ImportOffer => {
    const host = hostOf(provider.baseUrl);
    const base = { key: `cc:${provider.app}:${provider.id}`, name: provider.name, host, model: provider.model };
    if (provider.baseUrl === null || host === null) return { ...base, outcome: { blocked: 'sign_in' } };
    if (!provider.hasKey) return { ...base, outcome: { blocked: 'no_key' } };
    if (provider.model === null) return { ...base, outcome: { blocked: 'no_model' } };
    if (stored(statuses, host, provider.model)) return { ...base, outcome: { blocked: 'added' } };
    const config = configuration({
      ref: refs.next(vendorAt(host) ?? provider.name), name: provider.name, baseUrl: provider.baseUrl,
      adapter: provider.app === 'claude' ? 'anthropic' : 'openai_compatible', keyed: true, model: provider.model,
    });
    if (config === null) return { ...base, outcome: { blocked: 'no_model' } };
    return { ...base, outcome: { change: { op: 'import', configuration: config, source: { app: provider.app, id: provider.id } } } };
  });
}

/** What each model Magpie serves would bring: one profile per model, at the gateway, with no key. */
export function magpieOffers(gateway: Extract<MagpieGateway, { status: 'running' }>, statuses: readonly ProviderStatus[]): ImportOffer[] {
  const refs = new Refs(statuses);
  const host = hostOf(gateway.baseUrl)!;
  return gateway.models.map((model): ImportOffer => {
    // Every model sits at the same local address, so the line names only the model.
    const base = { key: `magpie:${model.id}`, name: model.label, host: null, model: model.id };
    if (stored(statuses, host, model.id)) return { ...base, outcome: { blocked: 'added' } };
    const config = configuration({
      ref: refs.next(`magpie-${model.id.split('/').pop() ?? model.id}`), name: `Magpie · ${model.label}`, baseUrl: gateway.baseUrl,
      adapter: 'openai_compatible', keyed: false, model: model.id, limits: model,
    });
    return config === null ? { ...base, outcome: { blocked: 'no_model' } } : { ...base, outcome: { change: { op: 'configure', configuration: config } } };
  });
}

/** The change as the default AI: the first import when nothing stored is the default yet, so the Bots have one to use. */
export function asDefault(change: ProviderWrite): ProviderWrite {
  return change.op === 'replace_secret' ? change : { ...change, configuration: { ...change.configuration, enabled: true } };
}
