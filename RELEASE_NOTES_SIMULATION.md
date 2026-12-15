# Simulación del formato compacto de releases

Este archivo previsualiza el formato que genera la automatización propuesta.

Formato objetivo:

- sin hashes de commit;
- enlaces cortos a la PR como `#NN` apuntando a `/pull/NN`;
- personas autoras/coauthores como menciones nativas `@usuario`, no como enlaces Markdown a perfiles;
- el mismo contenido en la release PR, `CHANGELOG.md` y la GitHub Release.

## Arquitectura simulada

La opción implementada no reescribe las notas después de publicar la release.
En vez de eso, `scripts/release-please-runner.mjs` ejecuta release-please
mediante su library API y registra un `changelog-type` personalizado llamado
`compact`.

Así, release-please sigue controlando:

- cálculo de versión;
- actualización de `package.json`;
- release PR;
- `CHANGELOG.md`;
- tag;
- GitHub Release.

Pero las notas que inserta en todos esos sitios ya nacen en formato compacto.

La migración de `v3.0`/`v3.1` en este repositorio afecta a `CHANGELOG.md` y a
las releases futuras. No reescribe automáticamente las GitHub Releases ya
publicadas; en particular, `v3.0` tiene un resumen manual más rico que no
conviene machacar sin decidirlo expresamente.

Detalle importante: la primera cabecera `## [versión](compare) (fecha)` no es
solo estética. release-please vuelve a parsear el body de la release PR mergeada
para copiar las notas a la GitHub Release. Si esa cabecera desaparece o cambia
de forma incompatible, la PR puede verse bien pero la release publicada puede
quedar vacía.

## Por qué runner propio y no otra action

- La action oficial no expone ningún input para registrar un `changelog-type`
  personalizado; solo permite elegir los tipos ya incorporados.
- Release Drafter genera muy bien el body final, pero no controla el
  `CHANGELOG.md` ni las notas de la release PR de release-please.
- El mecanismo usado aquí sí es el punto de extensión documentado de
  release-please (`ChangelogNotes` + `registerChangelogNotes`) y tiene
  precedentes reales en integraciones downstream como OpenHands y Coder.
- El CLI de release-please tiene una opción `--plugin`, pero carga módulos con
  `require()` desde su propio directorio, no inicializa una API clara y no emite
  los outputs de GitHub Actions. También se puede precargar código con
  `node --import`, pero seguirían haciendo falta dos comandos separados
  (`github-release` y `release-pr`) y una capa para outputs/modos de prueba.
- Convertirlo en una composite action local o publicarlo como action/npm
  package reutilizable sería posible, pero añade empaquetado y versionado sin
  beneficio práctico mientras solo lo consuma este repositorio.
- `New Contributors` se omite deliberadamente para mantener el formato compacto;
  las personas ya aparecen como menciones nativas en cada entrada. Podría
  añadirse después como sección opcional si se decide que aporta suficiente
  valor frente al ruido extra.

## Release `v3.0.1`

```markdown
## [3.0.1](https://github.com/JoShMiQueL/opencode-devin/compare/v3.0.0...v3.0.1) (2026-12-15)

### Bug Fixes

* join tool-call argument fragments to their call by @JoShMiQueL and @Nasus20202 in [#53](https://github.com/JoShMiQueL/opencode-devin/pull/53)
* resolve effort variants through the catalog by @JoShMiQueL in [#54](https://github.com/JoShMiQueL/opencode-devin/pull/54)
```

## Release `v3.0.0`

Las entradas de `v3.0.0` fueron commits directos sin PR asociada. En ese caso el
formato muestra autoría, pero no inventa un enlace de PR ni vuelve a mostrar el
hash:

```markdown
## [3.0.0](https://github.com/JoShMiQueL/opencode-devin/compare/v2.0.3...v3.0.0) (2026-12-15)

### Features

* rewrite Devin provider for OpenCode V2 by @JoShMiQueL

### Bug Fixes

* match the Devin CLI token exchange by @JoShMiQueL
* preserve Windows browser auth URLs by @JoShMiQueL
```

## Body completo de una release PR futura

La release PR seguirá teniendo la cabecera/pie del robot de release-please,
pero la parte central ya será compacta:

```markdown
:robot: I have created a release *beep* *boop*
---

## [3.0.2](https://github.com/JoShMiQueL/opencode-devin/compare/v3.0.1...v3.0.2) (2026-12-15)

### Bug Fixes

* join tool-call argument fragments to their call by @JoShMiQueL and @Nasus20202 in [#53](https://github.com/JoShMiQueL/opencode-devin/pull/53)
* resolve effort variants through the catalog by @JoShMiQueL in [#54](https://github.com/JoShMiQueL/opencode-devin/pull/54)

---
This PR was generated with [Release Please](https://github.com/googleapis/release-please). See [documentation](https://github.com/googleapis/release-please#release-please).
```

## Breaking changes y scopes

Ejemplo hipotético:

```markdown
## [4.0.0](https://github.com/JoShMiQueL/opencode-devin/compare/v3.0.1...v4.0.0) (2026-12-15)

### ⚠ BREAKING CHANGES

* **provider:** accounts without a Cascade catalog must use the fallback model family by @JoShMiQueL in [#61](https://github.com/JoShMiQueL/opencode-devin/pull/61)

### Features

* **provider:** require explicit catalog capability mapping by @JoShMiQueL in [#61](https://github.com/JoShMiQueL/opencode-devin/pull/61)

### Bug Fixes

* **cascade:** preserve empty streamed text deltas by @JoShMiQueL in [#62](https://github.com/JoShMiQueL/opencode-devin/pull/62)
```

## Dry-run real

Para probar el runner sin crear ni modificar nada en GitHub:

```bash
bun install --frozen-lockfile
GITHUB_TOKEN="$(gh auth token)" GITHUB_REPOSITORY="JoShMiQueL/opencode-devin" node scripts/release-please-runner.mjs --dry-run --local-config
```

El dry-run usa la API de GitHub para leer el estado real, imprime el body de
la release PR y una vista previa de `CHANGELOG.md`, pero no crea tags, releases
ni pull requests.
