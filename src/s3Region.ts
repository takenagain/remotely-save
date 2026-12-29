/**
 * The S3 region, as far as the endpoint tells it: most providers have it in the host name.
 *
 * Pure module: no Obsidian imports and no I/O, so it can be unit-tested.
 */

/** Hosts whose region is fixed, or has a form of its own (first group). */
const PROVIDERS: readonly (readonly [host: RegExp, region?: string])[] = [
  [/^s3\.amazonaws\.com$/, "us-east-1"],
  [/^s3\.wasabisys\.com$/, "us-east-1"],
  [/\.r2\.cloudflarestorage\.com$/, "auto"],
  [/^gateway\.storjshare\.io$/, "global"],
  [/(?:^|\.)s3\.([a-z0-9-]+)\.scw\.cloud$/],
  [/(?:^|\.)s3\.([a-z0-9-]+)\.(?:io|perf)\.cloud\.ovh\.(?:net|us)$/],
  [/(?:^|\.)cos\.(?!accelerate\.)([a-z0-9-]+)\.myqcloud\.com$/],
  [/(?:^|\.)(?!cdn\.)([a-z0-9-]+)\.digitaloceanspaces\.com$/],
  [/(?:^|\.)([a-z0-9-]+)\.your-objectstorage\.com$/],
  [/(?:^|\.)([a-z0-9-]+)\.vultrobjects\.com$/],
];

/**
 * The form of AWS, which many others use too, as a part of the host of its own or behind "s3-":
 * us-west-2, eu-central-003, us-gov-west-1. The dot behind it tells that it is typed to the end.
 */
const COMMON_FORM =
  /(?:^|\.)(?:s3-(?:fips-)?|sos-)?([a-z]{2}(?:-[a-z]+)+-\d+)(?=\.)/g;

/** The region of an S3 endpoint, or "" when the endpoint does not tell it. */
export const regionFromEndpoint = (endpoint: string): string => {
  const host = endpoint
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/^.*@/, "")
    .replace(/:\d*$/, "");
  for (const [pattern, region] of PROVIDERS) {
    const match = pattern.exec(host);
    if (match !== null) {
      return region ?? match[1];
    }
  }
  // the last one: a bucket name in front can look like a region
  return [...host.matchAll(COMMON_FORM)].pop()?.[1] ?? "";
};

/**
 * The region field beside the endpoint field. It follows the endpoint. A region that the user
 * entered stays, until the endpoint names another one than it did then.
 */
export class RegionField {
  /** The region that the endpoint names, or "". */
  private named: string;
  /** The last one that it named. It names none while it is typed. */
  private lastNamed: string;

  constructor(
    endpoint: string,
    public region: string
  ) {
    this.named = regionFromEndpoint(endpoint);
    this.lastNamed = this.named;
  }

  /** Takes the new endpoint, and returns the region that belongs to it. */
  endpointChanged(endpoint: string): string {
    const region = this.region.trim();
    const isEntered = region !== "" && region !== this.lastNamed;
    this.named = regionFromEndpoint(endpoint);
    const isOther = this.named !== "" && this.named !== this.lastNamed;
    if (isOther || !isEntered) {
      this.region = this.named;
    }
    this.lastNamed = this.named || this.lastNamed;
    return this.region;
  }

  regionChanged(region: string) {
    this.region = region;
    this.lastNamed = this.named;
  }
}
