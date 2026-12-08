#!/usr/bin/env bash
# 从已发布的云端把最新批注拉回本地
#
#   bash scripts/pull-cloud-data.sh
#
# 为什么必须有：部署包里带着 data/ 快照，重新发布时会上传本地这份，
# 把同事/你在云端改过的批注覆盖掉。改代码后重新部署前，先跑这个。
set -e
BASE="${ANNO_CLOUD_BASE:-https://anno-kit.app.workbuddy.host}"
CODE="${ANNO_CLOUD_CODE:-5KGS3NVST5}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "云端：$BASE"
PROJECTS=$(curl -s "$BASE/api/projects?sharecode=$CODE" | node -e "
let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{
  try{const d=JSON.parse(s);console.log((Array.isArray(d)?d:[]).map(p=>p.id).join(' '));}catch(e){console.log('')}
});")

if [ -z "$PROJECTS" ]; then
  echo "没读到项目列表：检查 sharecode 或链接是否失效"
  exit 1
fi

for pid in $PROJECTS; do
  dir="$ROOT/data/projects/$pid"
  mkdir -p "$dir"
  curl -s "$BASE/api/projects/$pid/annotations?sharecode=$CODE" -o /tmp/_annos_$pid.json
  node -e "
const fs=require('fs');
const d=JSON.parse(fs.readFileSync('/tmp/_annos_$pid.json','utf8'));
const list=Array.isArray(d)?d:(d.annotations||[]);
if(!list.length){console.log('  跳过 $pid（云端没读到批注）');process.exit(0)}
fs.writeFileSync('$dir/annotations.json', JSON.stringify(list,null,1));
console.log('  项目 $pid：批注', list.length, '条 → 已写回本地');
"
done

echo ""
echo "现在可以安全重新部署：bash scripts/deploy-cloud.sh"
