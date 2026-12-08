import { z } from "zod";

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export const Weekday = z.enum(WEEKDAYS);
export type Weekday = z.infer<typeof Weekday>;

/** How far hosted apps may upgrade on their own. Majors always need review. */
export const AutoMergeLevel = z.enum(["off", "security_patches", "all_patches", "patches_and_minors"]);
export type AutoMergeLevel = z.infer<typeof AutoMergeLevel>;

/** When routine (non-security) upgrade PRs may be opened. */
export const UpgradeSchedule = z
  .object({
    days: z.array(Weekday).min(1),
    startHour: z.number().int().min(0).max(23),
    endHour: z.number().int().min(1).max(24),
    timezone: z.string().min(1).max(64),
  })
  .refine((s) => s.endHour > s.startHour, { message: "the window must end after it starts", path: ["endHour"] });
export type UpgradeSchedule = z.infer<typeof UpgradeSchedule>;

export const UpgradeGrouping = z.enum(["none", "by_ecosystem", "all_non_major"]);
export type UpgradeGrouping = z.infer<typeof UpgradeGrouping>;

export const CompromisedResponse = z.enum(["fix_pr", "fix_pr_and_out_of_policy"]);
export type CompromisedResponse = z.infer<typeof CompromisedResponse>;

/**
 * Org policy for how hosted apps take dependency and base image upgrades.
 * Launchpad renders it into each project's Renovate config and the agent skills.
 */
export const UpgradePolicy = z
  .object({
    /** Days a new version must be public before it is offered. Guards against hijacked releases. */
    releaseAgeDays: z.number().int().min(0).max(30),
    securitySkipsReleaseAge: z.boolean(),
    autoMerge: AutoMergeLevel,
    requiredChecks: z.object({
      ci: z.boolean(),
      gates: z.boolean(),
      imageScan: z.boolean(),
    }),
    /** What happens when a version in use is found compromised or vulnerable. */
    compromisedResponse: CompromisedResponse,
    /** Days a deployment can stay out of policy before it is blocked. */
    graceDays: z.number().int().min(0).max(90),
    schedule: UpgradeSchedule,
    grouping: UpgradeGrouping,
  })
  .refine((p) => p.autoMerge === "off" || p.requiredChecks.ci, {
    message: "auto-merge needs CI to pass",
    path: ["requiredChecks", "ci"],
  });
export type UpgradePolicy = z.infer<typeof UpgradePolicy>;

export const DEFAULT_UPGRADE_POLICY: UpgradePolicy = {
  releaseAgeDays: 3,
  securitySkipsReleaseAge: true,
  autoMerge: "security_patches",
  requiredChecks: { ci: true, gates: true, imageScan: true },
  compromisedResponse: "fix_pr_and_out_of_policy",
  graceDays: 7,
  schedule: { days: ["mon", "tue", "wed", "thu"], startHour: 6, endHour: 18, timezone: "UTC" },
  grouping: "by_ecosystem",
};

export const MirrorKind = z.enum(["artifactory", "harbor", "pull_through", "other"]);
export type MirrorKind = z.infer<typeof MirrorKind>;

/** A registry mirror nodes and builds pull through, for example an Artifactory remote repository. */
export const CreateRegistryMirrorInput = z.object({
  name: z.string().trim().min(1).max(80),
  kind: MirrorKind,
  /** Registry host and optional path prefix, no scheme: registry.example.com/dockerhub */
  endpoint: z
    .string()
    .trim()
    .min(3)
    .max(255)
    .regex(/^[a-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._\/-]+)?$/, "a registry host and optional path, without https://"),
  /** The upstream registry this mirrors, for example docker.io. */
  upstream: z
    .string()
    .trim()
    .min(3)
    .max(255)
    .regex(/^[a-z0-9.-]+(:[0-9]{1,5})?$/, "a registry host such as docker.io"),
  note: z.string().trim().max(500).optional(),
});
export type CreateRegistryMirrorInput = z.infer<typeof CreateRegistryMirrorInput>;
