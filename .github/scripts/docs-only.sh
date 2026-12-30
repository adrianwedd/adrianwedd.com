#!/usr/bin/env bash
# Decide whether this Pages run may skip the build and deploy (#907).
# Writes docs_only=true|false to $GITHUB_OUTPUT. Anything short of proof that
# only documentation changed is a full build.
#
# Env: EVENT_NAME, PR_HEAD_SHA (pull requests), GITHUB_REPOSITORY and GH_TOKEN
# with deployments:read (pushes). Expects a checkout of depth 2 or more.
set -uo pipefail

DOCS='^(docs/|AGENTS\.md$|CLAUDE\.md$|README\.md$|LICENSE$|\.github/ISSUE_TEMPLATE/)'

decide() { # true|false, reason
  echo "docs_only=$1: $2"
  echo "docs_only=$1" >> "$GITHUB_OUTPUT"
  exit 0
}

case "${EVENT_NAME:-}" in
  pull_request)
    # The checkout is GitHub's test merge. Its first parent is the base branch,
    # so this diff is what merging would change; no merge base is needed.
    head=$(git rev-parse -q --verify 'HEAD^2') || decide false "HEAD is not a merge, or its parents were not fetched"
    [ "$head" = "${PR_HEAD_SHA:-}" ] || decide false "the test merge is not of this pull request's head"
    base='HEAD^1'
    ;;
  push)
    # shellcheck disable=SC2016 # GraphQL variables, not shell
    # Compare with what is live, not with the previous push. A source change whose
    # deploy failed, was held, or was superseded in the queue is still unpublished,
    # and a documentation push after it must not skip it. If more than one commit
    # is marked live, there is no telling which one is.
    base=$(gh api graphql -F owner="${GITHUB_REPOSITORY%/*}" -F name="${GITHUB_REPOSITORY#*/}" -f query='
      query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
        deployments(environments: ["github-pages"], first: 30, orderBy: {field: CREATED_AT, direction: DESC}) {
          nodes { commitOid state } } } }' \
      --jq '[.data.repository.deployments.nodes[] | select(.state == "ACTIVE") | .commitOid] | unique | if length == 1 then .[0] // empty else empty end') \
      || decide false "could not read the live deployment"
    [[ "$base" =~ ^[0-9a-f]{40}$ ]] || decide false "no single live deployment found"
    git cat-file -e "$base^{commit}" 2>/dev/null || git fetch -q --no-tags --depth=1 origin "$base" \
      || decide false "could not fetch the live commit $base"
    ;;
  *) decide false "${EVENT_NAME:-unknown event} always builds" ;;
esac

# --no-renames lists both ends of a move, so moving source into docs/ counts as
# a source change.
changed=$(git diff --no-renames --name-only "$base" HEAD) || decide false "could not compare $base with HEAD"
[ -n "$changed" ] || decide false "nothing differs from $base"

printf 'Changed since %s:\n%s\n' "$(git rev-parse "$base")" "$changed"
other=$(printf '%s\n' "$changed" | grep -vE "$DOCS")
case $? in
  0) decide false "includes $(printf '%s\n' "$other" | head -1)" ;;
  1) decide true "documentation only" ;;
  *) decide false "could not classify the changed files" ;;
esac
