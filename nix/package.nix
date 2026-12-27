{
  lib,
  buildNpmPackage,
}:

# The server itself. It reads and writes the .ics files (vdir) directly; there is no runtime
# dependency besides Node. vdirsyncer, if used, stays an external tool.
# TODO(maintainer): npmDepsHash must be recomputed whenever package-lock.json changes (this
# change set did); set it to lib.fakeHash, build, and copy the reported hash.
let
  packageJson = lib.importJSON ../package.json;
in
buildNpmPackage {
  pname = packageJson.name;
  inherit (packageJson) version;

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../package-lock.json
      ../tsconfig.json
      ../tsconfig.typecheck.json
      ../vitest.config.ts
      ../vitest.global-setup.ts
      ../src
      ../spec
      ../docs
      ../examples
      ../README.md
    ];
  };

  npmDepsHash = "sha256-TCeS4Sg2dA4+wgZjudN6QwKdbcm8ZDTdCeDo2RowpZA=";

  doCheck = true;
  checkPhase = ''
    runHook preCheck
    npm test
    runHook postCheck
  '';

  # documentation and the example config go to share/doc/<name>, the Nix counterpart of
  # /usr/share/doc/<name>; the config itself is per user (~/.config), so nothing goes to etc
  postInstall = ''
    install -Dm644 examples/mcp-vdir.json $out/share/doc/mcp-vdir/examples/mcp-vdir.json
    install -Dm644 README.md $out/share/doc/mcp-vdir/README.md
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    rc=0
    $out/bin/mcp-vdir --bogus 2>/dev/null || rc=$?
    test "$rc" -eq 2
    test -f $out/share/doc/mcp-vdir/examples/mcp-vdir.json
    test -f $out/share/doc/mcp-vdir/README.md
    runHook postInstallCheck
  '';

  meta = {
    description = "MCP server for reading and changing events in local .ics calendars (vdir)";
    license = lib.licenses.mit;
    mainProgram = "mcp-vdir";
    platforms = lib.platforms.unix;
  };
}
