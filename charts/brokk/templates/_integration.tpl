{{/* A small service on port 8080 that only brokk-core calls: Deployment and
     Service. Takes root, name, values, recreate, env, mounts, volumes and
     podAnnotations (the last four as rendered YAML text). */}}
{{- define "brokk.integration" -}}
{{- $ := .root -}}
{{- $name := include "brokk.name" (list $ .name) -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ $name }}
  namespace: {{ $.Release.Namespace }}
  labels:
    {{- include "brokk.labels" (list $ .name) | nindent 4 }}
spec:
  replicas: 1
  {{- if .recreate }}
  # Its volume, and for LINE its session, allow one pod at a time.
  strategy:
    type: Recreate
  {{- end }}
  selector:
    matchLabels:
      app: {{ $name }}
  template:
    metadata:
      labels:
        {{- include "brokk.podLabels" (list $ .name) | nindent 8 }}
      {{- with .podAnnotations }}
      annotations:
        {{- . | nindent 8 }}
      {{- end }}
    spec:
      automountServiceAccountToken: false
      {{- include "brokk.podCommon" (list $ .recreate) | nindent 6 }}
      containers:
        - name: brokk-{{ .name }}
          image: {{ include "brokk.image" (list $ .name .values.image) }}
          imagePullPolicy: {{ $.Values.image.pullPolicy }}
          securityContext:
            {{- include "brokk.containerSecurity" $ | nindent 12 }}
          ports:
            - name: http
              containerPort: 8080
          env:
            {{- .env | trim | nindent 12 }}
            {{- include "brokk.otelEnv" $ | nindent 12 }}
            {{- with .values.extraEnv }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
          {{- with .mounts }}
          volumeMounts:
            {{- . | trim | nindent 12 }}
          {{- end }}
          readinessProbe:
            httpGet: { path: /healthz, port: http }
            periodSeconds: 10
          livenessProbe:
            httpGet: { path: /healthz, port: http }
            initialDelaySeconds: 10
            periodSeconds: 20
          resources:
            {{- toYaml .values.resources | nindent 12 }}
      {{- with .volumes }}
      volumes:
        {{- . | trim | nindent 8 }}
      {{- end }}
---
apiVersion: v1
kind: Service
metadata:
  name: {{ $name }}
  namespace: {{ $.Release.Namespace }}
  labels:
    app.kubernetes.io/part-of: brokk
spec:
  selector:
    app: {{ $name }}
  ports:
    - { name: http, protocol: TCP, port: 8080, targetPort: http }
{{- end -}}

{{- define "brokk.instancesVersion" -}}
brokk/instances-version: {{ .Values.prometheus.instancesVersion | default (sha256sum .Values.prometheus.instancesJson | trunc 16) | quote }}
{{- end -}}
