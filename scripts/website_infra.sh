#!/usr/bin/env bash
#
# Create or update the AWS side of the website: three CloudFormation stacks,
# in order, each taking the previous one's outputs.
#
#   1. mediacache-website-zone         infra/website-zone.yaml         us-east-1
#   2. mediacache-website-certificate  infra/website-certificate.yaml  us-east-1
#   3. mediacache-website              infra/website.yaml              eu-west-2
#
# Between 1 and 2 the domain's registrar must delegate to the new zone: set
# its name servers to the zone's four (printed here). The certificate is
# validated through DNS records in that zone, so it can't be issued before.
# The script stops there until delegation is visible, then carries on.
#
# Re-running is safe: an unchanged stack is left alone. Runs on a maintainer's
# machine only, like every publish step.
#
# --no-site stops after the certificate. The site stack points the domain at
# CloudFront, which serves an empty bucket until `make publish-website`, so
# it's created on release day rather than ahead of it.
#
# Usage:  scripts/website_infra.sh [--no-site]   (AWS_PROFILE picks the CLI profile)

set -euo pipefail

NO_SITE=0
for arg in "$@"; do
  case "$arg" in
    --no-site) NO_SITE=1 ;;
    -h|--help) sed -n '2,/^$/s/^# \{0,1\}//p' "$0"; exit 0 ;;
    *) echo "❌  Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/dev_machine_only.sh
. "$REPO_ROOT/scripts/lib/dev_machine_only.sh"
dev_machine_only "The website's infrastructure"

DOMAIN="${WEBSITE_DOMAIN:-mediacache.dev}"
STACK="${WEBSITE_STACK:-mediacache-website}"
SITE_REGION="${WEBSITE_REGION:-eu-west-2}"
# CloudFront takes certificates only from us-east-1; the zone is global.
GLOBAL_REGION=us-east-1

aws sts get-caller-identity >/dev/null 2>&1 || {
  echo "❌  Not signed in to AWS. Run:  aws login${AWS_PROFILE:+ --profile $AWS_PROFILE}" >&2
  exit 1
}

deploy() {
  local region="$1" name="$2" template="$3"; shift 3
  echo "── $name ($region)"
  aws cloudformation deploy --region "$region" --stack-name "$name" \
    --template-file "$template" --no-fail-on-empty-changeset \
    --parameter-overrides "DomainName=$DOMAIN" "$@"
}

output() {
  aws cloudformation describe-stacks --region "$1" --stack-name "$2" \
    --query "Stacks[0].Outputs[?OutputKey=='$3'].OutputValue" --output text
}

deploy "$GLOBAL_REGION" "$STACK-zone" infra/website-zone.yaml
ZONE_ID="$(output "$GLOBAL_REGION" "$STACK-zone" HostedZoneId)"
NAME_SERVERS="$(output "$GLOBAL_REGION" "$STACK-zone" NameServers | tr ',' '\n' | sort)"

# Asks the TLD's own server: a public resolver can serve the old name servers
# for hours after the registry has the new ones.
TLD_NS="$(dig +short NS "${DOMAIN#*.}" | head -1)"
delegated="$(dig +norec +noall +authority NS "$DOMAIN" @"$TLD_NS" | awk '$4 == "NS" { sub(/\.$/, "", $5); print $5 }' | sort)"
if [ "$delegated" != "$NAME_SERVERS" ]; then
  echo ""
  echo "⏸   $DOMAIN isn't delegated to the Route 53 zone yet. At the registrar, set its"
  echo "    name servers to these four, then run this again:"
  echo "$NAME_SERVERS" | sed 's/^/      /'
  echo ""
  echo "    Currently:"
  echo "${delegated:-      (none)}" | sed 's/^/      /'
  exit 3
fi
echo "✅  $DOMAIN is delegated to zone $ZONE_ID"

deploy "$GLOBAL_REGION" "$STACK-certificate" infra/website-certificate.yaml "HostedZoneId=$ZONE_ID"
CERT_ARN="$(output "$GLOBAL_REGION" "$STACK-certificate" CertificateArn)"

if [ "$NO_SITE" = 1 ]; then
  echo ""
  echo "✅  Certificate issued: $CERT_ARN"
  echo "    Create the site with:  make website-infra"
  exit 0
fi

deploy "$SITE_REGION" "$STACK" infra/website.yaml "HostedZoneId=$ZONE_ID" "CertificateArn=$CERT_ARN"

echo ""
echo "✅  Infrastructure ready: $(output "$SITE_REGION" "$STACK" Url)"
echo "    Fill it with:  make publish-website"
