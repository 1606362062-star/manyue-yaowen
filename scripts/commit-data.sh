#!/usr/bin/env bash
# 提交本组采集产出的数据文件。
# 策略：先 commit，再 fetch + pull --rebase 后 push；禁止 -X ours，
# 冲突时列出冲突文件并让 run 失败，避免静默覆盖远端新采样。
# 用法：scripts/commit-data.sh file1.json file2.json ...
set -u

if [ "$#" -eq 0 ]; then
  echo "No files given; nothing to commit."
  exit 0
fi

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git add -A -- "$@"

if git diff --cached --quiet; then
  echo "No content change; nothing to commit."
  exit 0
fi

git commit -m "Sync data snapshots [skip ci]"

for i in $(seq 1 8); do
  git fetch origin main
  if ! git pull --rebase origin main; then
    conflicts=$(git diff --name-only --diff-filter=U | tr '\n' ' ')
    if [ -n "$conflicts" ]; then
      echo "CONFLICT_FILES: $conflicts"
      git rebase --abort 2>/dev/null || true
      exit 1
    fi
    git rebase --abort 2>/dev/null || true
    sleep $((2 + i))
    continue
  fi
  if git push origin HEAD:main; then
    exit 0
  fi
  sleep $((2 + i))
done

echo "Failed to push after retries."
exit 1
