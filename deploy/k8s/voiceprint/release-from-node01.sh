#!/usr/bin/env bash
# Installed with the reviewed manifest in the host-owned control directory.
set -euo pipefail
umask 077

fail() { printf 'voiceprint: %s\n' "$*" >&2; exit 1; }
[[ $# == 1 && "$1" =~ ^[a-f0-9]{40}$ ]] || fail 'expected one full lowercase Git SHA'
sha=$1
namespace=ns-applications
name=huahuo-voiceprint
pool_key=alibabacloud.com/nodepool-id
source_dir=${HUAHUO_TEST_SOURCE_CHECKOUT:?Set the dedicated Server Git checkout}
context=${HUAHUO_TEST_ACK_CONTEXT:?Set the verified test context}
repository=${HUAHUO_TEST_ACR_REPOSITORY:?Set the existing Server ACR repository}
control_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
state_dir=${HUAHUO_TEST_ACK_STATE_DIR:-/var/lib/huahuo-test-ack}/voiceprint
manifest=$control_dir/k8s.yaml
[[ -f "$manifest" ]] || fail 'install the reviewed k8s.yaml alongside this script'
[[ "$repository" =~ ^huahuoai-docker-hub-registry-vpc\.cn-beijing\.cr\.aliyuncs\.com/[a-z0-9._-]+/[a-z0-9._-]+$ ]] || fail 'expected the Beijing ACR VPC repository'

mkdir -p -- "$state_dir"
exec 9>"$state_dir/deploy.lock"
flock -w 60 9 || fail 'another voiceprint deployment is running'
scratch=$(mktemp -d "$state_dir/run.XXXXXX")
forward_pid=
cleanup() {
  if [[ -n "$forward_pid" ]]; then kill "$forward_pid" 2>/dev/null || true; wait "$forward_pid" 2>/dev/null || true; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
exec 3>&1
log_path=$(mktemp "$state_dir/verify.$sha.XXXXXX")
exec >"$log_path" 2>&1

k() { kubectl --context="$context" --namespace="$namespace" "$@"; }
git_source() { git -C "$source_dir" "$@"; }
case "$(git_source remote get-url origin)" in
  https://github.com/kyriswu/huahuo-server|https://github.com/kyriswu/huahuo-server.git|git@github.com:kyriswu/huahuo-server.git|ssh://git@github.com/kyriswu/huahuo-server.git) ;;
  *) fail 'unexpected source repository';;
esac
# The fixed command is reserved for the protected workflow that checks exact-SHA push CI.
verify_tip() {
  [[ "$(git_source ls-remote --exit-code origin refs/heads/test)" == "$sha"$'\t'refs/heads/test ]] || fail 'test branch tip changed'
}
verify_tip
git_source fetch --quiet --no-tags --no-write-fetch-head origin '+refs/heads/test:refs/voiceprint-release/test'
[[ "$(git_source rev-parse --verify refs/voiceprint-release/test)" == "$sha" ]] || fail 'source tip changed while fetching'

# Only an active, schedulable node actually hosting a ready API/Worker counts.
# Validate the repository against both running Server Deployments on the chosen context.
for role in api worker; do
  k rollout status "deployment/huahuo-$role" --timeout=60s
  k get deployment "huahuo-$role" -o json | jq -e --arg role "$role" --arg prefix "$repository@sha256:" '
    [.spec.template.spec.containers[] | select(.name==$role) | .image | startswith($prefix)] == [true]' >/dev/null
  k get pods -l "app.kubernetes.io/name=huahuo-server,app.kubernetes.io/component=$role" -o json |
    jq -er '[.items[] | select(.metadata.deletionTimestamp==null and .status.phase=="Running")
      | select(any(.status.conditions[]?; .type=="Ready" and .status=="True")) | .spec.nodeName]
      | select(length>0) | unique[]' >"$scratch/$role.nodes"
done
sort -u "$scratch/api.nodes" "$scratch/worker.nodes" >"$scratch/nodes"
while IFS= read -r node; do
  k get node "$node" -o json | jq -er --arg key "$pool_key" '
    select(.spec.unschedulable!=true and any(.status.conditions[]?; .type=="Ready" and .status=="True"))
    | select(all(.spec.taints[]?; .effect!="NoSchedule" and .effect!="NoExecute"))
    | [.metadata.labels[$key],.metadata.labels["kubernetes.io/arch"],.metadata.labels["kubernetes.io/os"]]
    | select(all(.[]; type=="string" and length>0)) | @tsv'
done <"$scratch/nodes" | sort -u >"$scratch/target"
[[ $(wc -l <"$scratch/target") -eq 1 ]] || fail 'API and Worker must identify a single eligible pool and architecture'
IFS=$'\t' read -r pool arch os <"$scratch/target"
[[ "$pool" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$ && "$os" == linux && "$arch" =~ ^(arm64|amd64)$ ]] || fail 'unsupported business node labels'
for workload in funasr-cpu docling-cpu; do
  demand_pool=$(k get deployment "$workload" -o json | jq -er --arg key "$pool_key" '.spec.template.spec.nodeSelector[$key] | strings | select(length>0)')
  [[ "$pool" != "$demand_pool" ]] || fail 'API/Worker are on an on-demand inference node pool'
done

tag=$repository:voiceprint-$sha
digest_path=$state_dir/$sha-$arch.digest
if [[ -s "$digest_path" ]]; then
  read -r digest <"$digest_path"
else
  git_source archive --format=tar "${sha}:services/voiceprint" |
    docker buildx build --platform "linux/$arch" --label "org.opencontainers.image.revision=$sha" \
      --tag "$tag" --push --metadata-file "$scratch/build.json" -
  digest=$(jq -er '."containerimage.digest" | strings | select(test("^sha256:[0-9a-f]{64}$"))' "$scratch/build.json")
  printf '%s\n' "$digest" >"$scratch/digest"
  mv -- "$scratch/digest" "$digest_path"
fi
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || fail 'invalid build digest'
[[ "$(docker buildx imagetools inspect "$tag" --format '{{.Manifest.Digest}}')" == "$digest" ]] || fail 'tag and recorded digest disagree'
image=$repository@$digest
verify_tip

# Render only the installed control template. Apply ingress restrictions before the workload.
python3 "$control_dir/render.py" "$manifest" "$scratch" "$image" "$pool" "$arch"
for kind in NetworkPolicy Service Deployment; do
  k apply --dry-run=server -f "$scratch/$kind.yaml" -o name
done
existing_secret=$(k get secret "$name" --ignore-not-found -o name)
if [[ -z "$existing_secret" ]]; then
  python3 -c 'import json, secrets; print(json.dumps({"apiVersion":"v1","kind":"Secret","type":"Opaque","metadata":{"name":"huahuo-voiceprint","namespace":"ns-applications"},"stringData":{"VOICEPRINT_API_TOKEN":secrets.token_hex(32)}}))' |
    k create -f - -o name
fi
for kind in NetworkPolicy Service Deployment; do k apply -f "$scratch/$kind.yaml" -o name; done
k rollout status "deployment/$name" --timeout=12m
k get deployment "$name" -o json | jq -e --arg image "$image" --arg pool "$pool" --arg key "$pool_key" --arg arch "$arch" '
  .status.observedGeneration==.metadata.generation and .status.readyReplicas==1 and .status.updatedReplicas==1
  and .spec.template.spec.nodeSelector[$key]==$pool and .spec.template.spec.nodeSelector["kubernetes.io/arch"]==$arch
  and [.spec.template.spec.containers[] | select(.name=="voiceprint") | .image]==[$image]' >/dev/null

kubectl --context="$context" --namespace="$namespace" port-forward --address=127.0.0.1 \
  "service/$name" :8000 >"$scratch/forward.log" 2>&1 3>&- 9>&- &
forward_pid=$!
port=
for ((i=0; i<60; i++)); do
  kill -0 "$forward_pid" 2>/dev/null || fail 'loopback service port-forward stopped'
  port=$(sed -nE 's/^Forwarding from 127\.0\.0\.1:([0-9]+) -> 8000$/\1/p' "$scratch/forward.log" | head -1)
  [[ -z "$port" ]] || break
  sleep 1
done
[[ "$port" =~ ^[0-9]+$ ]] || fail 'service port-forward did not become ready'
url=http://127.0.0.1:$port
curl -fsS --noproxy '*' --max-time 5 "$url/readyz" | jq -e '.status=="ready" and (.modelId | type=="string" and length>0) and .dimension==192' >/dev/null
http=$(curl -sS --noproxy '*' --max-time 5 -X POST "$url/v1/embeddings" -o "$scratch/anon.json" -w '%{http_code}')
[[ "$http" == 401 ]] && jq -e '.code=="unauthorized"' "$scratch/anon.json" >/dev/null || fail 'anonymous request was not rejected'
printf '{"version":1,"sha":"%s","status":"deployed","digest":"%s"}\n' "$sha" "$digest" >&3
