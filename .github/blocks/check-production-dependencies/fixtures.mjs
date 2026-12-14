// Fixtures shared by the production dependency check tests.

export const name = "@photon-hq/example";
export const indirect = "@photon-hq/indirect";
export const metadata = async () => ({
  versions: { "1.0.0": {}, "2.0.0": {} },
  "dist-tags": { latest: "2.0.0-staging.1" },
});
export function fixture(version = "1.0.0") {
  return {
    source: "fixture",
    workspace: { packages: ["apps/*"], catalog: { [name]: version } },
    manifests: {
      ".": { name: "root", private: true },
      "apps/example": { name: "app", dependencies: { [name]: "catalog:" } },
    },
    lockfile: {
      lockfileVersion: "9.0",
      catalogs: { default: { [name]: { specifier: version, version } } },
      importers: {
        ".": {},
        "apps/example": {
          dependencies: { [name]: { specifier: "catalog:", version } },
        },
      },
      packages: { [`${name}@${version}`]: {}, [`${indirect}@1.0.0`]: {} },
      snapshots: {
        [`${name}@${version}`]: { dependencies: { [indirect]: "1.0.0" } },
        [`${indirect}@1.0.0`]: {},
      },
    },
  };
}

export function toolchainFixture() {
  return {
    lockfileVersion: "9.0",
    importers: { ".": { configDependencies: {}, packageManagerDependencies: {
      pnpm: { specifier: "12.11.2", version: "12.11.2" },
    } } },
    packages: { "pnpm@12.11.2": {} },
    snapshots: { "pnpm@12.11.2": {} },
  };
}

export const crateCommit = "c".repeat(40);
export const errorCommit = "e".repeat(40);
export const lockedCrate = (crate, version, repository, pin, commit, extra = {}) => ({
  name: crate,
  version,
  source: `git+https://github.com/photon-hq/${repository}?${pin}#${commit}`,
  ...extra,
});
export function cargoFixture() {
  return {
    source: "fixture",
    cargo: {
      lockfile: {
        version: 4,
        package: [
          { name: "service", version: "0.0.0", dependencies: ["photon-example", "serde"] },
          { name: "service-api", version: "0.0.0" },
          lockedCrate("photon-example", "1.2.0", "example", "tag=v3.0.0", crateCommit, { dependencies: ["photon-error"] }),
          lockedCrate("photon-error", "0.1.0", "error", "tag=v0.3.0", errorCommit),
          { name: "serde", version: "1.0.0", source: "registry+https://github.com/rust-lang/crates.io-index", checksum: "0" },
          { name: "public", version: "1.0.0-rc.1", source: `git+https://github.com/someone/public?branch=main#${crateCommit}` },
        ],
      },
      manifests: {
        ".": {
          package: { name: "service", version: "0.0.0" },
          workspace: {
            members: ["crates/*"],
            dependencies: {
              "photon-example": { version: "=1.2.0", git: "https://github.com/photon-hq/example", tag: "v3.0.0" },
            },
          },
          dependencies: { "photon-example": { workspace: true, features: ["axum"] }, serde: "1" },
        },
        "crates/api": { package: { name: "service-api", version: "0.0.0" } },
      },
    },
  };
}
