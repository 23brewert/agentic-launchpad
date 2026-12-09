{{/* Chart name. */}}
{{- define "launchpad.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Release full name, used as the prefix of every object. */}}
{{- define "launchpad.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/* Labels on every object. */}}
{{- define "launchpad.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "launchpad.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: launchpad
{{- end }}

{{/* Selector labels for one component. Call with (dict "root" $ "component" "api"). */}}
{{- define "launchpad.selectorLabels" -}}
app.kubernetes.io/name: {{ include "launchpad.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{/* All labels for one component. */}}
{{- define "launchpad.componentLabels" -}}
{{ include "launchpad.labels" .root }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{/* Object name for one component. */}}
{{- define "launchpad.componentName" -}}
{{- printf "%s-%s" (include "launchpad.fullname" .root) .component | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Tag for one component's image: its own, then image.tag, then the chart's appVersion. Empty when pinned by digest. */}}
{{- define "launchpad.imageTag" -}}
{{- $i := .image | default dict -}}
{{- if not (get $i "digest") -}}
{{- get $i "tag" | default .root.Values.image.tag | default .root.Chart.AppVersion | toString -}}
{{- end -}}
{{- end }}

{{/* True ("true") when a component runs a moving tag: main or latest. */}}
{{- define "launchpad.movingTag" -}}
{{- $tag := include "launchpad.imageTag" . -}}
{{- if has $tag (list "main" "latest") }}true{{ end -}}
{{- end }}

{{/*
Image reference for one component. Call with (dict "root" $ "component" "api" "image" .Values.api.image).
A version (0.2.0, 0.2.0-main.42), a digest, or the moving tags main and latest.
*/}}
{{- define "launchpad.image" -}}
{{- $g := .root.Values.image -}}
{{- $i := .image | default dict -}}
{{- $repo := get $i "repository" | default (printf "%s/%s/%s" $g.registry $g.repositoryPrefix .component) -}}
{{- with get $i "digest" -}}
{{- printf "%s@%s" $repo . -}}
{{- else -}}
{{- $tag := include "launchpad.imageTag" $ -}}
{{- if not (or (has $tag (list "main" "latest")) (regexMatch "^v?(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$" $tag)) -}}
{{- fail (printf "image tag %q for %s is not a version. Use a release such as 0.2.0, a main build such as 0.2.0-main.42, main or latest, or pin %s.image.digest." $tag .component .component) -}}
{{- end -}}
{{- printf "%s:%s" $repo $tag -}}
{{- end -}}
{{- end }}

{{/* Pull policy: Always for main and latest so a restart picks up the newest build, else image.pullPolicy. */}}
{{- define "launchpad.pullPolicy" -}}
{{- if include "launchpad.movingTag" . }}Always{{ else }}{{ .root.Values.image.pullPolicy }}{{ end -}}
{{- end }}

{{- define "launchpad.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "launchpad.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{- define "launchpad.appUrl" -}}
{{- required "appUrl is required, for example https://launchpad.example.com" .Values.appUrl | trimSuffix "/" -}}
{{- end }}

{{- define "launchpad.mcpUrl" -}}
{{- .Values.mcpUrl | default (printf "%s/mcp" (include "launchpad.appUrl" .)) -}}
{{- end }}

{{/* Pod settings shared by every component. Call with (dict "root" $ "component" "api"). */}}
{{- define "launchpad.podSpec" -}}
serviceAccountName: {{ include "launchpad.serviceAccountName" .root }}
automountServiceAccountToken: false
enableServiceLinks: false
securityContext:
  {{- toYaml .root.Values.podSecurityContext | nindent 2 }}
{{- with .root.Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .root.Values.priorityClassName }}
priorityClassName: {{ . }}
{{- end }}
{{- with .root.Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .root.Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .root.Values.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- if .root.Values.topologySpreadConstraints }}
topologySpreadConstraints:
  {{- range .root.Values.topologySpreadConstraints }}
  - {{ toYaml . | nindent 4 | trim }}
    labelSelector:
      matchLabels:
        {{- include "launchpad.selectorLabels" $ | nindent 8 }}
  {{- end }}
{{- end }}
{{- end }}

{{/* Pod template metadata. Call with (dict "root" $ "component" "api" "annotations" dict). */}}
{{- define "launchpad.podMetadata" -}}
labels:
  {{- include "launchpad.selectorLabels" . | nindent 2 }}
  {{- with .root.Values.podLabels }}
  {{- toYaml . | nindent 2 }}
  {{- end }}
{{- $annotations := merge (deepCopy (get . "annotations" | default dict)) .root.Values.podAnnotations }}
{{- with $annotations }}
annotations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end }}

{{/* Environment shared by the API and the gate worker. */}}
{{- define "launchpad.databaseEnv" -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ required "secrets.database.name is required" .Values.secrets.database.name }}
      key: {{ .Values.secrets.database.key }}
- name: LAUNCHPAD_GATE_EVIDENCE_MAX_AGE_HOURS
  value: {{ .Values.gates.evidenceMaxAgeHours | quote }}
{{- end }}

{{/*
Private CA trust (trustedCA in values). The bundle is mounted at
/etc/launchpad/ca/ca.crt. Node reads it through NODE_EXTRA_CA_CERTS, in
addition to its built-in roots; Go tools (cosign, syft, trivy, grype) read the
directory through SSL_CERT_DIR, in addition to the system bundle.
*/}}
{{- define "launchpad.caEnabled" -}}
{{- if or .Values.trustedCA.secret.name .Values.trustedCA.configMap.name }}true{{ end }}
{{- end }}

{{- define "launchpad.caEnv" -}}
{{- if include "launchpad.caEnabled" . }}
- name: NODE_EXTRA_CA_CERTS
  value: /etc/launchpad/ca/ca.crt
- name: SSL_CERT_DIR
  value: /etc/ssl/certs:/etc/launchpad/ca
{{- end }}
{{- end }}

{{- define "launchpad.caVolumeMount" -}}
{{- if include "launchpad.caEnabled" . }}
- name: trusted-ca
  mountPath: /etc/launchpad/ca
  readOnly: true
{{- end }}
{{- end }}

{{- define "launchpad.caVolume" -}}
{{- if .Values.trustedCA.secret.name }}
- name: trusted-ca
  secret:
    secretName: {{ .Values.trustedCA.secret.name }}
    items:
      - key: {{ .Values.trustedCA.secret.key }}
        path: ca.crt
{{- else if .Values.trustedCA.configMap.name }}
- name: trusted-ca
  configMap:
    name: {{ .Values.trustedCA.configMap.name }}
    items:
      - key: {{ .Values.trustedCA.configMap.key }}
        path: ca.crt
{{- end }}
{{- end }}
