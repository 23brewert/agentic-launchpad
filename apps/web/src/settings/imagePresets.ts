// Common trusted base images and registry mirrors that admins can add in one click.
// Registries, free tiers and licences checked on 2026-12-08; recheck when a publisher changes terms.
import type { CreateRegistryMirrorInput } from "@launchpad/core";
import type { BaseImageRule, BaseImageRuleInput, RegistryMirror } from "../api.js";

export interface ImagePreset {
  /** Canonical repository, may end in a one-segment * glob. */
  repository: string;
  label: string;
  tags?: string[];
}

export interface ImagePresetGroup {
  id: string;
  name: string;
  /** Licence and access terms, shown next to the group. */
  terms: string;
  url: string;
  images: ImagePreset[];
}

export const IMAGE_PRESET_GROUPS: ImagePresetGroup[] = [
  {
    id: "docker-official",
    name: "Docker Official Images",
    terms: "Free on Docker Hub, subject to its pull limits. Each image keeps its upstream licence.",
    url: "https://hub.docker.com/search?badges=official",
    images: [
      { repository: "docker.io/library/node", label: "Node.js" },
      { repository: "docker.io/library/python", label: "Python" },
      { repository: "docker.io/library/eclipse-temurin", label: "Eclipse Temurin (Java)" },
      { repository: "docker.io/library/golang", label: "Go" },
      { repository: "docker.io/library/ruby", label: "Ruby" },
      { repository: "docker.io/library/php", label: "PHP" },
      { repository: "docker.io/library/nginx", label: "NGINX" },
      { repository: "docker.io/library/alpine", label: "Alpine Linux" },
      { repository: "docker.io/library/debian", label: "Debian" },
      { repository: "docker.io/library/ubuntu", label: "Ubuntu" },
    ],
  },
  {
    id: "docker-hardened",
    name: "Docker Hardened Images",
    terms: "Free and Apache 2.0 licensed. Builds must sign in with docker login dhi.io using a Docker Hub account.",
    url: "https://docs.docker.com/dhi/",
    images: [{ repository: "dhi.io/*", label: "All Docker Hardened Images" }],
  },
  {
    id: "distroless",
    name: "Google distroless",
    terms: "Free and Apache 2.0 licensed. No shell or package manager in the final image.",
    url: "https://github.com/GoogleContainerTools/distroless",
    images: [{ repository: "gcr.io/distroless/*", label: "All distroless images (static, base, cc, java, nodejs, python)" }],
  },
  {
    id: "chainguard",
    name: "Chainguard Containers",
    terms: "The free tier serves only the latest and latest-dev tags; versioned tags need a Chainguard subscription. Pin by digest.",
    url: "https://images.chainguard.dev/",
    images: [{ repository: "cgr.dev/chainguard/*", label: "Free Chainguard images", tags: ["latest", "latest-dev"] }],
  },
  {
    id: "ubi",
    name: "Red Hat Universal Base Images",
    terms: "Free to use and redistribute under the UBI EULA, with or without a Red Hat subscription.",
    url: "https://catalog.redhat.com/software/base-images",
    images: [
      { repository: "registry.access.redhat.com/ubi10/*", label: "UBI 10 (ubi, minimal, micro and language runtimes)" },
      { repository: "registry.access.redhat.com/ubi9/*", label: "UBI 9 (ubi, minimal, micro and language runtimes)" },
    ],
  },
  {
    id: "dotnet",
    name: "Microsoft .NET",
    terms: "Free and MIT licensed, from the Microsoft Artifact Registry.",
    url: "https://mcr.microsoft.com/catalog?search=dotnet",
    images: [{ repository: "mcr.microsoft.com/dotnet/*", label: ".NET runtime, ASP.NET Core and runtime-deps" }],
  },
];

/** Why there is no Bitnami preset, shown under the list so admins do not go looking for it. */
export const BITNAMI_NOTE =
  "Bitnami is not offered: since September 2025 the free docker.io/bitnami catalog is gone, bitnamilegacy gets no updates, and free Bitnami Secure Images are latest-only and meant for development.";

/** The registry host of a canonical repository. */
export function registryOf(repository: string): string {
  return repository.split("/")[0]!;
}

/** Endpoints of registered mirrors that serve this repository's registry, so mirrored pulls are admitted too. */
export function mirrorsFor(repository: string, mirrors: Pick<RegistryMirror, "endpoint" | "upstream">[]): string[] {
  const registry = registryOf(repository);
  return mirrors.filter((m) => m.upstream === registry).map((m) => m.endpoint);
}

export function presetRule(image: ImagePreset, group: ImagePresetGroup, mirrors: Pick<RegistryMirror, "endpoint" | "upstream">[]): BaseImageRuleInput {
  return {
    repository: image.repository,
    tags: image.tags ?? [],
    digests: [],
    mirrors: mirrorsFor(image.repository, mirrors),
    tiers: [],
    expiresAt: null,
    note: `${group.name} preset`,
  };
}

export function isAdded(image: ImagePreset, rules: Pick<BaseImageRule, "repository">[]): boolean {
  return rules.some((r) => r.repository === image.repository);
}

export interface MirrorPreset {
  id: string;
  /** Ready to add as is, or a template whose endpoint the admin fills in. */
  ready: boolean;
  input: CreateRegistryMirrorInput;
  detail: string;
}

export const MIRROR_PRESETS: MirrorPreset[] = [
  {
    id: "gcr-mirror",
    ready: true,
    input: { name: "Google Docker Hub mirror", kind: "pull_through", endpoint: "mirror.gcr.io", upstream: "docker.io", note: "Google's cache of frequently pulled Docker Hub images." },
    detail: "Google's public cache of popular Docker Hub images, such as mirror.gcr.io/library/node. Rarely pulled images may be missing.",
  },
  {
    id: "ecr-public-library",
    ready: true,
    input: {
      name: "Amazon ECR Public Docker Official Images",
      kind: "pull_through",
      endpoint: "public.ecr.aws/docker/library",
      upstream: "docker.io",
      note: "Docker Official Images republished on Amazon ECR Public.",
    },
    detail: "Docker Official Images on Amazon ECR Public, such as public.ecr.aws/docker/library/node. Avoids Docker Hub pull limits.",
  },
  {
    id: "artifactory-dockerhub",
    ready: false,
    input: { name: "Artifactory Docker Hub remote", kind: "artifactory", endpoint: "artifactory.example.com/dockerhub-remote", upstream: "docker.io" },
    detail: "An Artifactory remote repository that proxies Docker Hub. Replace the host and repository key with yours.",
  },
  {
    id: "artifactory-ghcr",
    ready: false,
    input: { name: "Artifactory GitHub Container Registry remote", kind: "artifactory", endpoint: "artifactory.example.com/ghcr-remote", upstream: "ghcr.io" },
    detail: "An Artifactory remote repository for ghcr.io.",
  },
  {
    id: "artifactory-quay",
    ready: false,
    input: { name: "Artifactory Quay remote", kind: "artifactory", endpoint: "artifactory.example.com/quay-remote", upstream: "quay.io" },
    detail: "An Artifactory remote repository for quay.io.",
  },
  {
    id: "artifactory-k8s",
    ready: false,
    input: { name: "Artifactory Kubernetes registry remote", kind: "artifactory", endpoint: "artifactory.example.com/k8s-remote", upstream: "registry.k8s.io" },
    detail: "An Artifactory remote repository for registry.k8s.io, for cluster add-ons.",
  },
  {
    id: "harbor-dockerhub",
    ready: false,
    input: { name: "Harbor Docker Hub proxy cache", kind: "harbor", endpoint: "harbor.example.com/dockerhub-proxy", upstream: "docker.io" },
    detail: "A Harbor proxy cache project for Docker Hub. Replace the host and project with yours.",
  },
];

export function mirrorAdded(preset: MirrorPreset, mirrors: Pick<RegistryMirror, "endpoint">[]): boolean {
  return mirrors.some((m) => m.endpoint === preset.input.endpoint);
}
