import { describe, expect, it } from "vitest";
import { invalidNamespace, parseNamespaces } from "./NetworkPanel.js";

describe("namespace lists", () => {
  it("splits on commas and spaces and drops repeats", () => {
    expect(parseNamespaces(" traefik, ingress-nginx  traefik,,")).toEqual(["traefik", "ingress-nginx"]);
    expect(parseNamespaces("")).toEqual([]);
    expect(invalidNamespace(["traefik", "Kube_System"])).toBe("Kube_System");
    expect(invalidNamespace(["cattle-monitoring-system"])).toBeUndefined();
  });
});
