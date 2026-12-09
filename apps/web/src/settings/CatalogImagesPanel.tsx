import { type FormEvent, useState } from "react";
import { api, type CatalogImageKind, type CatalogImageRow } from "../api.js";
import { Badge, describeError, Field, LoadError, Loading, useLoad } from "../lib/ui.js";

const KIND_LABELS: Record<CatalogImageKind, string> = {
  postgres: "PostgreSQL",
  redis: "Redis",
  "redis-sentinel": "Redis Sentinel",
  bucket: "Bucket (MinIO)",
};

const EXAMPLES: Record<CatalogImageKind, string> = {
  postgres: "registry.example.com/cloudnative-pg/postgresql:18.7-standard-trixie",
  redis: "registry.example.com/opstree/redis:v8.2.1",
  "redis-sentinel": "registry.example.com/opstree/redis-sentinel:v7.0.15",
  bucket: "quay.io/minio/minio:RELEASE.2025-09-07T16-13-09Z",
};

const SOURCE_LABELS: Record<CatalogImageRow["source"], string> = { "built-in": "Built in", chart: "Chart", portal: "Portal" };

/** The portal's own entries as the map the API stores. */
export function portalMap(rows: CatalogImageRow[]): Partial<Record<CatalogImageKind, Record<string, string>>> {
  const out: Partial<Record<CatalogImageKind, Record<string, string>>> = {};
  for (const row of rows.filter((r) => r.source === "portal")) (out[row.kind] ??= {})[row.version] = row.image;
  return out;
}

/**
 * Images the catalog services (PostgreSQL, Redis, buckets) run. Launchpad's
 * built-in images and chart values are the starting point; entries saved here
 * win for the same kind and version.
 */
export function CatalogImagesPanel({ canEdit }: { canEdit: boolean }) {
  const [load, reload] = useLoad(() => api.catalogImages());
  const [kind, setKind] = useState<CatalogImageKind>("redis");
  const [version, setVersion] = useState("default");
  const [image, setImage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function save(rows: CatalogImageRow[]) {
    setBusy(true);
    setError(undefined);
    try {
      await api.saveCatalogImages(portalMap(rows));
      setImage("");
      reload();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  function add(e: FormEvent, rows: CatalogImageRow[]) {
    e.preventDefault();
    const v = version.trim() || "default";
    const kept = rows.filter((r) => !(r.kind === kind && r.version === v));
    void save([...kept, { kind, version: v, image: image.trim(), source: "portal" }]);
  }

  return (
    <section className="panel stack-tight" aria-labelledby="catalog-images-title">
      <div>
        <h2 id="catalog-images-title">Catalog service images</h2>
        <p className="hint">
          What PostgreSQL, Redis and bucket dependencies run, by version. These come from the operators that run the services, so they are
          separate from the allowed images above, which are what apps build on: the Redis operator, for example, needs its own Redis images and
          cannot run <span className="mono">docker.io/library/redis</span>. Launchpad ships working images; replace one here to pull from your own
          registry or pin another version. <span className="mono">default</span> is used when launchpad.yaml names no version.
        </p>
      </div>
      {load.state === "loading" && <Loading what="catalog images" />}
      {load.state === "error" && <LoadError what="Catalog images" error={load.error} onRetry={reload} />}
      {load.state === "ready" && (
        <>
          {load.data.items.length === 0 ? (
            <p className="hint">No catalog images are set. PostgreSQL and buckets use the operator's default image.</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Service</th>
                  <th scope="col">Version</th>
                  <th scope="col">Image</th>
                  <th scope="col">Set in</th>
                  {canEdit && <th scope="col"><span className="visually-hidden">Actions</span></th>}
                </tr>
              </thead>
              <tbody>
                {load.data.items.map((row) => (
                  <tr key={`${row.kind}/${row.version}`}>
                    <td>{KIND_LABELS[row.kind]}</td>
                    <td className="mono">{row.version}</td>
                    <td className="mono">{row.image}</td>
                    <td>
                      <Badge tone={row.source === "portal" ? "accent" : "neutral"}>{SOURCE_LABELS[row.source]}</Badge>
                    </td>
                    {canEdit && (
                      <td>
                        {row.source === "portal" && (
                          <button
                            type="button"
                            className="link-button hint"
                            disabled={busy}
                            onClick={() => void save(load.data.items.filter((r) => r !== row))}
                          >
                            {row.replaces ? "Reset" : "Remove"}
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {canEdit && (
            <form className="row catalog-image-form" onSubmit={(e) => add(e, load.data.items)}>
              <Field label="Service" htmlFor="ci-kind">
                <select id="ci-kind" value={kind} onChange={(e) => setKind(e.target.value as CatalogImageKind)}>
                  {load.data.kinds.map((k) => (
                    <option key={k} value={k}>
                      {KIND_LABELS[k]}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Version" htmlFor="ci-version">
                <input id="ci-version" className="mono" value={version} onChange={(e) => setVersion(e.target.value)} />
              </Field>
              <Field label="Image" htmlFor="ci-image">
                <input
                  id="ci-image"
                  className="mono"
                  required
                  placeholder={EXAMPLES[kind]}
                  value={image}
                  onChange={(e) => setImage(e.target.value)}
                />
              </Field>
              <button type="submit" className="button button-primary" disabled={busy || !image.trim()}>
                Save image
              </button>
            </form>
          )}
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </section>
  );
}
