{{/* The prefix of every component's name: `brokk` for a release named brokk. */}}
{{- define "brokk.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 40 | trimSuffix "-" -}}
{{- else if contains "brokk" .Release.Name -}}
{{- .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-brokk" .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{/* (list $ "core") -> brokk-core */}}
{{- define "brokk.name" -}}
{{- printf "%s-%s" (include "brokk.fullname" (index . 0)) (index . 1) -}}
{{- end -}}

{{/* (list $ "core") -> the labels on a component's objects */}}
{{- define "brokk.labels" -}}
app: {{ include "brokk.name" . }}
app.kubernetes.io/part-of: brokk
{{- end -}}

{{/* (list $ "core") -> the labels on a component's pods */}}
{{- define "brokk.podLabels" -}}
app: {{ include "brokk.name" . }}
app.kubernetes.io/name: {{ include "brokk.name" . }}
app.kubernetes.io/part-of: brokk
{{- end -}}

{{/* (list $ "line" 8080) -> http://brokk-line.<namespace>.svc.<domain>:8080 */}}
{{- define "brokk.url" -}}
{{- $ := index . 0 -}}
{{- printf "http://%s.%s.svc.%s:%d" (include "brokk.name" (list $ (index . 1))) $.Release.Namespace $.Values.clusterDomain (int (index . 2)) -}}
{{- end -}}

{{/* (list $ "core" .Values.core.image) -> the component's image */}}
{{- define "brokk.image" -}}
{{- $ := index . 0 -}}
{{- $image := index . 2 | default dict -}}
{{- $repository := $image.repository | default (printf "%s/%s" $.Values.image.registry (index . 1)) -}}
{{- printf "%s:%s" $repository ($image.tag | default $.Values.image.tag | default $.Chart.AppVersion) -}}
{{- end -}}

{{- define "brokk.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: ["ALL"]
{{- end -}}

{{/* (list $ fsGroup?) -> settings every brokk pod shares */}}
{{- define "brokk.podCommon" -}}
{{- $ := index . 0 -}}
{{/* Without this Kubernetes sets BROKK_<SERVICE>_PORT, which clashes with settings. */ -}}
enableServiceLinks: false
{{- with $.Values.image.pullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  {{- if index . 1 }}
  fsGroup: 1000
  {{- end }}
  seccompProfile:
    type: RuntimeDefault
{{- end -}}

{{/* (list "ENV" (dict "name" secret "key" key)) -> an env entry from a Secret */}}
{{- define "brokk.secretEnv" -}}
- name: {{ index . 0 }}
  valueFrom:
    secretKeyRef:
      name: {{ (index . 1).name }}
      key: {{ (index . 1).key }}
{{- end -}}

{{- define "brokk.otelEnv" -}}
{{- with .Values.telemetry.otlpEndpoint }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ . }}
{{- end }}
{{- end -}}

{{/* Keeps what holds data when the release is removed or stops rendering it. */}}
{{- define "brokk.keep" -}}
helm.sh/resource-policy: keep
argocd.argoproj.io/sync-options: Prune=false,Delete=false
{{- end -}}

{{/* (list $ name size) -> a volume claim that outlives the release */}}
{{- define "brokk.claim" -}}
{{- $ := index . 0 -}}
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: {{ index . 1 }}
  namespace: {{ $.Release.Namespace }}
  labels:
    app.kubernetes.io/part-of: brokk
  annotations:
    {{- include "brokk.keep" $ | nindent 4 }}
spec:
  accessModes:
    - ReadWriteOnce
  {{- with $.Values.storageClass }}
  storageClassName: {{ . }}
  {{- end }}
  resources:
    requests:
      storage: {{ index . 2 }}
{{- end -}}

{{- define "brokk.dbHostPort" -}}
{{- if .Values.postgresql.create -}}
{{- printf "%s-rw.%s.svc.%s:5432" .Values.postgresql.name .Release.Namespace .Values.clusterDomain -}}
{{- else -}}
{{- printf "%s:%d" (required "postgresql.host is required when postgresql.create is false" .Values.postgresql.host) (int .Values.postgresql.port) -}}
{{- end -}}
{{- end -}}

{{- define "brokk.databaseEnv" -}}
{{- $secret := .Values.postgresql.uriSecret -}}
{{- if .Values.postgresql.create -}}
{{- $secret = dict "name" (printf "%s-app" .Values.postgresql.name) "key" "uri" -}}
{{- end -}}
{{- include "brokk.secretEnv" (list "BROKK_DATABASE_URL" $secret) -}}
{{- end -}}

{{/* Turns a peer from values into one entry of a policy's `to` or `from`. */}}
{{- define "brokk.peer" -}}
{{- if .cidr -}}
- ipBlock:
    cidr: {{ .cidr }}
    {{- with .except }}
    except:
      {{- toYaml . | nindent 6 }}
    {{- end }}
{{- else -}}
- namespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: {{ .namespace }}
  {{- with .podLabels }}
  podSelector:
    matchLabels:
      {{- toYaml . | nindent 6 }}
  {{- end }}
{{- end }}
{{- end -}}

{{/* (list $ "model" "harness") -> networkPolicy.peers.model, or a failure
     naming it: without the peer the component could not reach its server. */}}
{{- define "brokk.requirePeer" -}}
{{- $peer := index (index . 0).Values.networkPolicy.peers (index . 1) | default dict -}}
{{- if not (or $peer.namespace $peer.cidr) -}}
{{- fail (printf "networkPolicy.peers.%s needs `namespace` (with `podLabels`) or `cidr`: %s could not reach it otherwise. Or set networkPolicy.enabled=false." (index . 1) (index . 2)) -}}
{{- end -}}
{{- end -}}

{{/* (list $ "model" "harness" port...) -> one egress rule to that peer */}}
{{- define "brokk.egressTo" -}}
{{- $ := index . 0 -}}
{{- include "brokk.requirePeer" . -}}
- to:
    {{- include "brokk.peer" (index $.Values.networkPolicy.peers (index . 1)) | nindent 4 }}
  ports:
    {{- range slice . 3 }}
    - { protocol: TCP, port: {{ . }} }
    {{- end }}
{{- end -}}

{{/* (list $ "to" "core" port...) -> one rule to or from another component */}}
{{- define "brokk.component" -}}
- {{ index . 1 }}:
    - podSelector:
        matchLabels:
          app: {{ include "brokk.name" (list (index . 0) (index . 2)) }}
  ports:
    {{- range slice . 3 }}
    - { protocol: TCP, port: {{ . }} }
    {{- end }}
{{- end -}}

{{- define "brokk.egressDatabase" -}}
{{- if .Values.postgresql.create -}}
- to:
    - podSelector:
        matchLabels:
          cnpg.io/cluster: {{ .Values.postgresql.name }}
  ports:
    - { protocol: TCP, port: 5432 }
{{- else -}}
{{- include "brokk.egressTo" (list . "database" "brokk" (int .Values.postgresql.port)) -}}
{{- end -}}
{{- end -}}

{{- define "brokk.egressTelemetry" -}}
{{- if .Values.telemetry.otlpEndpoint -}}
{{- include "brokk.egressTo" (list . "telemetry" "brokk" (int .Values.networkPolicy.ports.telemetry)) -}}
{{- end -}}
{{- end -}}

{{/* The public internet: never a private, tailnet, link-local or loopback address. */}}
{{- define "brokk.publicInternet" -}}
- ipBlock:
    cidr: 0.0.0.0/0
    except:
      - 10.0.0.0/8
      - 172.16.0.0/12
      - 192.168.0.0/16
      - 100.64.0.0/10
      - 169.254.0.0/16
      - 127.0.0.0/8
{{- end -}}

{{- define "brokk.sandboxNamespace" -}}
{{- .Values.sandbox.namespace | default (printf "%s-sandboxes" .Release.Namespace) -}}
{{- end -}}

{{/* By pod, not the Service's address, which is rewritten before the check. */}}
{{- define "brokk.egressDns" -}}
- to:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: kube-system
      podSelector:
        matchLabels:
          k8s-app: kube-dns
  ports:
    - { protocol: UDP, port: 53 }
    - { protocol: TCP, port: 53 }
{{- end -}}
