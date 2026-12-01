# Contributing to MediaCache

*Of Those Who Build, Those Who Question, and Those Who Leave the Cache Greater Than They Found It*

---

## Of the Contributors

I love him who questions the request that others fetch without thought, for he desireth not merely to write code, but to understand why the bytes must travel at all.

I love him who bringeth not merely a solution, but a better question; for the former may mend a function, but the latter may spare a thousand needless requests.

I love him who seeketh not the praise of the maintainer, but the truth of the failing test; for praise with falsehood is a poisoned gift, and a green build founded upon a lie is no victory.

I love him who findeth a bug and bringeth with it a reproduction, for he hath not merely cried out against the darkness, but hath carried a lamp into it.

I love him who improveth the cache and leaveth behind a test, so that those who come after him may know not merely that the code worketh, but that it continueth to work.

I love him who maketh the simple thing simpler, the obscure thing clearer, and the necessary thing possible across platforms; for MediaCache hath no kingdom in which it desireth to reign alone.

I love him who resisteth the temptation to build another abstraction when a single honest function would suffice. For complexity, too, is a form of debt, and there are those who borrow from tomorrow without ever intending to repay.

I love him who dareth to say unto the maintainer, *“Here thou art mistaken,”* and who bringeth reasons rather than merely raising his voice. For no branch is sacred, no implementation beyond question, and no author made wiser by the mere fact of having committed first.

I love him who breaketh his own elegant design when the evidence demandeth it, and who preferreth a humble correction to a beautiful failure.

I love him who remembereth that the network is unreliable, that storage is finite, that platforms are strange, and that the user careth not for the cleverness of our machinery, but whether the video playeth when it is needed.

I love him who buildeth not for one device alone, nor for one framework, nor for one happy path, but who seeketh a cache that serveth many masters without becoming the servant of any.

I love him who leaveth the code more understandable than he found it, the documentation more truthful, and the tests more worthy of trust. For he hath added not only to the project, but to the freedom of those who shall maintain it.

I love him who knoweth when **not** to contribute: who refuseth the unnecessary feature, the redundant dependency, the abstraction without a purpose, and the pull request whose chief justification is that it can be made.

I love him who, having made a mistake, concealeth it not; and him who, having discovered another's mistake, wieldeth his knowledge not as a weapon, but as a tool.

And above all, I love him who desireth not that MediaCache should remain forever as he made it, but that it should become something greater than he could have made alone.

For the cache is not the possession of its first builder, nor the monument of its most prolific contributor. It is a work passed from hand to hand, from mind to mind, across platforms and generations of code.

Let each bring what he can improve, and let none pretend that what he hath built is beyond improvement.

For what hath been fetched need not be fetched again; what hath been learned need not be learned anew; and what hath been made better should not be made worse merely to preserve the pride of its maker.

**Contribute not that thy name may endure in the commits, but that the work may endure beyond thy name.**

**Thus spoke the Keeper of The Cache.**

---

## Before Thou Contributest

- Read the relevant documentation before changing an API.
- Reproduce bugs before attempting to fix them.
- Add tests for new behaviour and regressions.
- Preserve cross-platform consistency unless a platform-specific difference is necessary.
- Document breaking changes and explain the reasons behind them.
- Keep pull requests focused, reviewable, and honest about their limitations.

---

## Getting started

You need Node 20 or later and pnpm for the JavaScript packages, CMake and a C++17 compiler for the
C++ core, and ffmpeg for the test media. The native SDKs and tester apps need more (Xcode,
the Android SDK and NDK, Flutter); the README's [Prerequisites](README.md#prerequisites)
table lists what each part needs.

```bash
git clone https://github.com/MediaCacheDev/media-cache.git
cd media-cache
pnpm install
make test-unit        # JS core, its browser suite, and the C++ core
```

The `Makefile` is the interface to everything: building, testing, generating, and
publishing to the local registries the tester apps install from. Its header lists every
target. The README's [Building](README.md#building) and [Testing](README.md#testing)
sections explain the suites and the tester apps, and
[Packaging & Distribution](README.md#packaging--distribution) covers the local registries.

## How the repository works

[`AGENTS.md`](AGENTS.md) is the full set of conventions. The ones that matter most:

- **Behaviour lives in the two cores** (`js/core` and `cpp/libmediacache`). The React
  Native, Capacitor, Swift, Kotlin and Flutter bindings translate types and cross their
  bridge, and little else.
- **Every feature exists on every platform**, with the same names and semantics, and is
  tested at every level: core unit tests, binding unit tests, and end-to-end tests in the
  tester apps under `examples/`. `conformance/` holds test vectors both cores run.
- **Some files are generated.** Edit the source and regenerate: `make sync-cpp` after
  changing `cpp/libmediacache`, `make gen-log-vocabulary` after `logging/vocabulary.json`,
  `make bump-versions` after `versions.env`, and so on. Each generator has a `check-*`
  target that fails on drift.
- **The README is the documentation.** The website is generated from it: after editing
  the README, run `cd website && npm run sync`.

## Submitting a change

1. Open an issue first for anything larger than a small fix, so the approach can be
   agreed before you write it.
2. Add a test that fails without your change.
3. Run `pnpm lint`, `pnpm typecheck` and the relevant `make test-*` and `make check-*`
   targets.
4. Update the README and the `CHANGELOG.md` of each package you changed, if users will
   notice the change.
5. Open a pull request that says what changed and why, and what you couldn't test.

Report security problems privately, as described in [SECURITY.md](SECURITY.md).

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
