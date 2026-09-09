# Maven Central — reserve the `dev.mediacache` namespace

Maven Central doesn't reserve individual artifacts; you claim the **namespace**
(groupId). Owning `dev.mediacache` reserves **every** artifact under it
(`dev.mediacache:media-cache` and anything future) — no placeholder publish
needed. Because you own `mediacache.dev`, verify it by DNS.

## Steps (one-time, ~5 min + DNS propagation)

1. Sign in to the **Central Portal**: https://central.sonatype.com
   (Use `dev@mediacache.dev` so ownership is org-aligned, not personal.)
2. Go to **Account → Namespaces → Add Namespace**.
3. Enter `dev.mediacache`. The portal shows a **verification key** (a random
   string).
4. In your DNS provider for `mediacache.dev`, add a **TXT record**:

   ```
   Host/Name:  @            (i.e. mediacache.dev, the apex)
   Type:       TXT
   Value:      <the verification key the portal gave you>
   ```

5. Back in the portal, click **Verify**. Once DNS propagates (minutes to a few
   hours), the namespace flips to **Verified** — you now own `dev.mediacache`.
6. You can delete the TXT record afterward (optional; leaving it is harmless).

## Notes

- This is **manual** (portal + DNS); there's no CLI for namespace verification.
- No `0.0.1` placeholder AAR is required — verification alone reserves the whole
  namespace. (You chose namespace-only.)
- Publishing actual artifacts later is already scripted in
  `../../scripts/publish_maven.sh` (uses a Central **user token**, which you
  generate under Account → Generate User Token).
- Alternative (not used here): the `io.github.<user>` scheme verifies via a
  GitHub repo instead of DNS. We deliberately use the domain-based
  `dev.mediacache` so the org move (`danielkpl2` → `MediaCacheDev`) can't affect
  it.
