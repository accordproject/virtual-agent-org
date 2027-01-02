/** The public npm registry: which versions a package has published. */
export class NpmRegistry {
  constructor(private fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {}

  /** The package's published versions, or null if the registry has no such package. */
  async versions(name: string): Promise<string[] | null> {
    const res = await this.fetchImpl(`https://registry.npmjs.org/${name.replace("/", "%2f")}`, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`npm registry ${name}: ${res.status} ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as { versions?: Record<string, unknown> };
    return Object.keys(body.versions ?? {});
  }
}
