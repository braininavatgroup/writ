# Conductor setup and actions

Conductor stores these repository settings in the app. Local and organization
cloud workspaces do not read `.conductor/settings.toml`. Keep script logic in
this repository and configure the commands below through Conductor Settings.
Merging this file does not update app settings.

## Scripts

- Setup: leave empty.
- Archive: leave empty. Conductor removes the ordinary worktree and preserves
  `.context`. No hook here owns resources outside the workspace.
- Run mode: `nonconcurrent`.

Do not delete or prune nested worktrees during archive. Preserve their files.
A moved nested linked worktree can retain an old Git registration path. Inspect
its registration after restoration before resuming work; Git repair can affect
other worktrees in the same repository. Use separate Conductor workspaces for
new independent work instead of nesting checkouts in `.context`.

## Actions

Local previews use the assigned `CONDUCTOR_PORT`; cloud previews register their
fixed port with Conductor. Phone previews are local-only and use Tailscale.
Keep all HTTP servers bound to loopback.

### layout-preview

Available in: local. Icon: `play`.

```sh
WRIT_UPDATE_FEED= WRIT_SUPPORT_EMAIL= WRIT_ERROR_REPORT_URL= ./build.sh --fast && ./dist/Writ.app/Contents/MacOS/Writ --preview
```

### site-preview

Available in: local. Icon: `globe`.

```sh
python3 -m http.server "${CONDUCTOR_PORT:?Conductor did not allocate a local port}" --bind 127.0.0.1 --directory site/public
```

### site-cloud-preview

Available in: cloud. Icon: `cloud`.

```sh
conductor preview set --port 8000 && python3 -m http.server 8000 --bind 127.0.0.1 --directory site/public
```

### site-phone-preview

Available in: local. Icon: `smartphone`.

```sh
~/.agents/skills/preview/preview.sh run "${CONDUCTOR_PORT:?Conductor did not allocate a local port}" -- python3 -m http.server "${CONDUCTOR_PORT:?Conductor did not allocate a local port}" --bind 127.0.0.1 --directory site/public
```

### unit-tests (default)

Available in: local. Icon: `test-tube`.

```sh
python3 site/test_site_copy.py && python3 site/test_feature_map.py && python3 tools/test_verify_signing.py && python3 tools/test_workflows.py && swift test --scratch-path .build-test
```

The layout action explicitly opens the app preview when selected. It is not
part of setup. Device and desktop verification still require an attended task.
