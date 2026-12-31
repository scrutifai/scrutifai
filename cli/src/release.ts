// The one place that says where the parts of ScrutifAI on a PC come from: the app itself (server), the internet gate
// of the computers (egress) and the starting set of programs of the computers (base).
//
// With no registry (`registry: ''`) nothing is downloaded: the three parts are the ones a developer builds on the PC
// ("Build the images" in docs/install.md), under the names in BUILT_HERE. With a registry the names are
// `<registry>/scrutifai-<part>:<version>`, and `scrutifai up` downloads a part that is not on the PC (download.ts).
// A part with a digest is fetched by that digest, so a name that was changed on the registry later cannot change
// what runs.
//
// The owner sets the constant at release time with scripts/publish_images.ps1, which writes the lines between the
// two marks below. Nothing else writes them. A developer can try another registry or version without editing this
// file: SCRUTIFAI_REGISTRY and SCRUTIFAI_VERSION in the environment the command runs in. That is the person's own
// environment: no web page, request or pack file reaches it, and no name from one of those is ever downloaded.
// SCRUTIFAI_REGISTRY=none means no registry: the parts built on the PC, nothing downloaded. The tests of the commands
// run with it, so they hold whatever this copy was published as.
//
// This file takes nothing but types from other files.

export type Part = 'server' | 'egress' | 'base';
export const PARTS: readonly Part[] = ['server', 'egress', 'base'];

export interface Release {
  /** Where the parts are downloaded from, for example ghcr.io/scrutifai. '': nowhere, they are built on the PC. */
  registry: string;
  /** The version the parts were published under. */
  version: string;
  /** sha256 digests of the published parts. A part without one is fetched by its version. */
  digests: Partial<Record<Part, string>>;
  /** The size of each part in MB, for the line a person reads. A part without one is shown without a size. */
  sizes: Partial<Record<Part, number>>;
}

// <release> written by scripts/publish_images.ps1. Do not edit by hand between the two marks.
export const RELEASE: Release = {
  registry: 'ghcr.io/scrutifai',
  version: '0.3.6',
  digests: {
    server: 'sha256:532626e655ee495bb1abbac482115bd545b787baf970af257df99a4503c64c53',
    egress: 'sha256:f044c8cb23b1bb6d9fb125a2de1b8f5aa17d06c13fce5cfc25de28281b779730',
    base: 'sha256:bad224238b999ad63b7cd50c4cd72420976b25f489e3797d6f5ae0264246c9a1',
  },
  sizes: { server: 234, egress: 96, base: 949 },
};
// </release>

/** The names of the parts when they are built on the PC. deploy/open/docker-compose.yml has the same defaults. */
export const BUILT_HERE: Readonly<Record<Part, string>> = {
  server: 'scrutifai-server:open-dev',
  egress: 'scrutifai-egress:open-dev',
  base: 'scrutifai-desktop-base:dev',
};
const REPOS: Readonly<Record<Part, string>> = { server: 'scrutifai-server', egress: 'scrutifai-egress', base: 'scrutifai-desktop-base' };

/** host[:port] and then path parts, lower case: nothing that Docker could read as an option, a tag or a digest. */
export const REGISTRY = /^(?=[^\n]{1,200}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)*$/;
export const VERSION = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
export const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** SCRUTIFAI_REGISTRY=none: no registry, whatever this copy was published as. */
export const NONE = 'none';
const isPart = (p: unknown): p is Part => typeof p === 'string' && (PARTS as readonly string[]).includes(p);
const DAMAGED = 'This copy of ScrutifAI does not say rightly where its parts come from. Install ScrutifAI again.';

/** The constant as it must be. A wrong shape is an error here, never a name handed to Docker. */
export function checkRelease(r: Release): Release {
  const bad = (): never => { throw new Error(DAMAGED); };
  if (!r || typeof r !== 'object') bad();
  if (typeof r.registry !== 'string' || (r.registry !== '' && !REGISTRY.test(r.registry))) bad();
  if (typeof r.version !== 'string' || !VERSION.test(r.version)) bad();
  const digests = r.digests ?? {};
  const sizes = r.sizes ?? {};
  if (typeof digests !== 'object' || typeof sizes !== 'object') bad();
  for (const [k, v] of Object.entries(digests)) if (!isPart(k) || typeof v !== 'string' || !DIGEST.test(v) || !r.registry) bad();
  for (const [k, v] of Object.entries(sizes)) if (!isPart(k) || !Number.isInteger(v) || (v as number) < 0 || (v as number) > 500_000) bad();
  return r;
}

/** The release this command uses: the constant, or what the person's own environment names in its place. */
export function releaseOf(env: Record<string, string | undefined>, file: Release = RELEASE): Release {
  checkRelease(file);
  const get = (name: string): string => {
    const key = Object.keys(env).find((k) => k.toUpperCase() === name); // Windows names have no case
    return (key === undefined ? '' : env[key] ?? '');
  };
  const registry = get('SCRUTIFAI_REGISTRY');
  const version = get('SCRUTIFAI_VERSION');
  if (registry && registry !== NONE && !REGISTRY.test(registry)) throw new Error('SCRUTIFAI_REGISTRY is not a place ScrutifAI can download from. It looks like: ghcr.io/scrutifai');
  if (version && !VERSION.test(version)) throw new Error(`SCRUTIFAI_VERSION is not a version ScrutifAI can download. It looks like: ${file.version}`);
  if (registry === NONE) return { registry: '', version: version || file.version, digests: {}, sizes: {} };
  const now = { registry: registry || file.registry, version: version || file.version };
  // The digests and sizes belong to one registry and one version.
  const same = now.registry === file.registry && now.version === file.version;
  return { ...now, digests: same ? { ...file.digests } : {}, sizes: same ? { ...file.sizes } : {} };
}

/** The name a part has on this PC: the name Docker starts it by. */
export function partName(r: Release, part: Part): string {
  if (!isPart(part)) throw new Error(`not a part of ScrutifAI: ${String(part)}`);
  return r.registry ? `${r.registry}/${REPOS[part]}:${r.version}` : BUILT_HERE[part];
}

/** What a part is downloaded by: its digest when the release has one, otherwise its name. */
export function pullRef(r: Release, part: Part): string {
  if (!isPart(part)) throw new Error(`not a part of ScrutifAI: ${String(part)}`);
  const digest = r.digests[part];
  return r.registry && digest ? `${r.registry}/${REPOS[part]}@${digest}` : partName(r, part);
}
