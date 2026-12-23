# Third-party notices

SacaCuenta includes the third-party software listed here. Each component stays under its own licence. The SacaCuenta licence does not limit any right that those licences give you.

SacaCuenta itself is under the SacaCuenta Software License in `LICENSE`. The components below are not: each keeps its own licence, and section 7 of the SacaCuenta licence confirms that it does not limit those rights.

This inventory describes the SacaCuenta 1.0.0 image for linux/amd64. Licence texts are in `licenses/` in this repository and in `/licenses/third-party/` in the image.

## 1. npm packages in the application

| Package | Version | Licence | Source of the licence text |
|---|---|---|---|
| `next` | 16.4.6 | MIT | from the package |
| `react` | 19.3.0 | MIT | from the package |
| `react-dom` | 19.3.0 | MIT | from the package |
| `sharp` | 0.35.5 | Apache-2.0 | from the package |
| `@img/colour` | 1.1.0 | MIT | from the package |
| `@img/sharp-linux-x64` | 0.35.5 | Apache-2.0 | from the package |
| `@img/sharp-libvips-linux-x64` | 1.3.4 | LGPL-3.0-or-later | see licenses/libvips; upstream packaging licence and notices from sharp-libvips v1.3.4 |
| `@swc/helpers` | 0.5.23 | Apache-2.0 | from the package |
| `detect-libc` | 2.1.2 | Apache-2.0 | from the package |
| `semver` | 7.8.6 | ISC | from the package |
| `styled-jsx` | 5.1.6 | MIT | from the package |
| `client-only` | 0.0.1 | MIT | package ships no file; text of its upstream repository facebook/react v19.3.0 |
| `@next/env` | 16.4.6 | MIT | package ships no file; text of its upstream repository vercel/next.js (same version) |

Texts: `licenses/npm/`. The browser files served by the application contain code from `next`, `react` and `react-dom` (with its `scheduler` package, same licence and copyright as React), and the `core-js` polyfills.

## 2. Components bundled inside Next.js

Next.js 16.4.6 ships these as compiled files. Texts: `licenses/next-bundled/`. Notices written inside other Next.js files are collected in `licenses/next-bundled/_inline-headers.txt`. Next.js does not publish exact versions for most of them.

| Component | Licence | Note |
|---|---|---|
| `@edge-runtime/cookies` | MIT | no file in next; text of vercel/edge-runtime |
| `@edge-runtime/ponyfill` | MIT | no file in next; text of vercel/edge-runtime |
| `@edge-runtime/primitives` | MIT | no file in next; text of vercel/edge-runtime |
| `@hapi/accept` | BSD-3-Clause | from the next package |
| `@mswjs/interceptors` | MIT | from the next package |
| `@napi-rs/triples` | MIT | from the next package |
| `@opentelemetry/api` | Apache-2.0 | from the next package |
| `@vercel/detect-agent` | Apache-2.0 | from the next package |
| `async-retry` | MIT | from the next package |
| `async-sema` | MIT | from the next package |
| `busboy` | MIT | from the next package |
| `bytes` | MIT | from the next package |
| `ci-info` | MIT | from the next package |
| `commander` | MIT | from the next package |
| `comment-json` | MIT | from the next package |
| `compression` | MIT | from the next package |
| `conf` | MIT | from the next package |
| `content-disposition` | MIT | from the next package |
| `cookie` | MIT | from the next package |
| `cross-spawn` | MIT | from the next package |
| `debug` | MIT | from the next package |
| `edge-runtime` | MIT | from the next package |
| `fast-jwt` | Apache-2.0 | from the next package |
| `find-up` | MIT | from the next package |
| `fresh` | MIT | from the next package |
| `hash.js` | MIT | from the next package |
| `httpxy` | MIT | from the next package |
| `image-detector` | MIT | derived from image-size: see next-bundled/image-size |
| `image-size` | MIT | from the next package |
| `ipaddr.js` | MIT | from the next package |
| `is-animated` | MIT | from the next package |
| `is-docker` | MIT | from the next package |
| `is-wsl` | MIT | from the next package |
| `nanoid` | MIT | from the next package |
| `next-server` | MIT | Next.js runtime bundles; contain React and packages of this table |
| `p-limit` | MIT | from the next package |
| `p-queue` | MIT | from the next package |
| `path-browserify` | MIT | from the next package |
| `path-to-regexp` | MIT | from the next package |
| `picomatch` | MIT | from the next package |
| `react-is` | MIT | from the next package |
| `regenerator-runtime` | MIT | from the next package |
| `semver` | ISC | from the next package |
| `send` | MIT | from the next package |
| `source-map` | BSD-3-Clause | from the next package |
| `stacktrace-parser` | MIT | from the next package |
| `string-hash` | CC0-1.0 | public-domain dedication declared upstream |
| `strip-ansi` | MIT | from the next package |
| `superstruct` | MIT | from the next package |
| `tar` | BlueOak-1.0.0 | from the next package |
| `text-table` | MIT | from the next package |
| `watchpack` | MIT | from the next package |
| `write-file-atomic` | ISC | from the next package |
| `ws` | MIT | from the next package |
| `zod` | MIT | from the next package |
| `zod-validation-error` | MIT | from the next package |
| `core-js 3.38.1` | MIT | browser polyfill file shipped by Next.js; text from upstream tag v3.38.1 |

## 3. libvips and the libraries linked into it

`@img/sharp-libvips-linux-x64` 1.3.4 contains one shared library, `libvips-cpp.so.8.18.7`. It is unmodified from the npm package. It was built by the sharp-libvips project, tag `v1.3.4` (commit `ebb95f8add54eee8bed840e3fb587e4cbec857d7`), from the sources below. The npm package has a signed build attestation that names that tag, commit and public build run. Texts: `licenses/libvips/` and `licenses/texts/`.

| Library | Version | Licence stated by sharp-libvips | Source |
|---|---|---|---|
| zlib-ng | 2.3.3 | [zlib License](https://github.com/zlib-ng/zlib-ng/blob/develop/LICENSE.md) | <https://github.com/zlib-ng/zlib-ng/archive/2.3.3.tar.gz> |
| libffi | 3.8.0 | MIT License | <https://github.com/libffi/libffi/releases/download/v3.8.0/libffi-3.8.0.tar.gz> |
| glib | 2.90.0 | LGPLv3 | <https://download.gnome.org/sources/glib/2.90/glib-2.90.0.tar.xz> |
| libxml2 | 2.15.4 | MIT License | <https://download.gnome.org/sources/libxml2/2.15/libxml2-2.15.4.tar.xz> |
| libexif | 0.6.26 | LGPLv3 | <https://github.com/libexif/libexif/releases/download/v0.6.26/libexif-0.6.26.tar.xz> |
| lcms | 2.19.1 | MIT License | <https://github.com/mm2/Little-CMS/releases/download/lcms2.19.1/lcms2-2.19.1.tar.gz> |
| aom | 3.15.1 | BSD 2-Clause + [Alliance for Open Media Patent License 1.0](https://aomedia.org/license/patent-license/) | <https://storage.googleapis.com/aom-releases/libaom-3.15.1.tar.gz> |
| libheif | 1.23.5 | LGPLv3 | <https://github.com/strukturag/libheif/releases/download/v1.23.5/libheif-1.23.5.tar.gz> |
| mozjpeg | 0826579 | [zlib License, IJG License, BSD 3-Clause](https://github.com/mozilla/mozjpeg/blob/master/LICENSE.md) | <https://github.com/mozilla/mozjpeg/archive/0826579.tar.gz> |
| libpng | 1.6.58 | [libpng License](https://github.com/pnggroup/libpng/blob/master/LICENSE) | <https://github.com/pnggroup/libpng/archive/v1.6.58.tar.gz> |
| libimagequant | 2.4.1 | [BSD 2-Clause](https://github.com/lovell/libimagequant/blob/main/COPYRIGHT) | <https://github.com/lovell/libimagequant/archive/v2.4.1.tar.gz> |
| libwebp | 1.6.0 | New BSD License | <https://storage.googleapis.com/downloads.webmproject.org/releases/webp/libwebp-1.6.0.tar.gz> |
| libtiff | 4.7.2 | [libtiff License](https://gitlab.com/libtiff/libtiff/blob/master/LICENSE.md) (BSD-like) | <https://gitlab.com/libtiff/libtiff/-/archive/v4.7.2/libtiff-v4.7.2.tar.gz> |
| highway | 1.4.0 | BSD 3-Clause | <https://github.com/google/highway/archive/1.4.0.tar.gz> |
| freetype | 2.14.3 | [freetype License](https://git.savannah.gnu.org/cgit/freetype/freetype2.git/tree/docs/FTL.TXT) (BSD-like) | <https://github.com/freetype/freetype/archive/VER-2-14-3.tar.gz> |
| expat | 2.8.5 | MIT License | <https://github.com/libexpat/libexpat/releases/download/R_2_8_5/expat-2.8.5.tar.xz> |
| libarchive | 3.8.9 | BSD 2-Clause | <https://github.com/libarchive/libarchive/releases/download/v3.8.9/libarchive-3.8.9.tar.xz> |
| fontconfig | 2.18.3 | [fontconfig License](https://gitlab.freedesktop.org/fontconfig/fontconfig/blob/main/COPYING) (BSD-like) | <https://gitlab.freedesktop.org/fontconfig/fontconfig/-/archive/2.18.3/fontconfig-2.18.3.tar.gz> |
| harfbuzz | 14.5.0 | MIT License | <https://github.com/harfbuzz/harfbuzz/archive/14.5.0.tar.gz> |
| pixman | 0.46.4 | MIT License | <https://cairographics.org/releases/pixman-0.46.4.tar.gz> |
| cairo | 1.18.6 | Mozilla Public License 1.1 | <https://cairographics.org/releases/cairo-1.18.6.tar.xz> |
| fribidi | 1.0.17 | LGPLv3 | <https://github.com/fribidi/fribidi/releases/download/v1.0.17/fribidi-1.0.17.tar.xz> |
| pango | 1.58.2 | LGPLv3 | <https://download.gnome.org/sources/pango/1.58/pango-1.58.2.tar.xz> |
| librsvg | 2.63.2 | LGPLv3 | <https://download.gnome.org/sources/librsvg/2.63/librsvg-2.63.2.tar.xz> |
| cgif | 0.5.4 | MIT License | <https://github.com/dloebl/cgif/archive/v0.5.4.tar.gz> |
| libultrahdr | 2.0.2 | MIT License | <https://github.com/google/libultrahdr/archive/v2.0.2.tar.gz> |
| libvips | 8.18.7 | LGPLv3 | <https://github.com/libvips/libvips/releases/download/v8.18.7/vips-8.18.7.tar.xz> |
| libnsgif | inside libvips 8.18.7 | MIT License | inside the libvips source |

The list published by sharp-libvips also names proxy-libintl. Its build recipe uses it only for musl and macOS, so it is not in this image.

Libraries under the LGPL are used under version 3 of that licence, through the "any later version" clause of versions 2 and 2.1. cairo is used under MPL 1.1.

The library also contains the Rust standard library and Rust crates used by librsvg. `licenses/rust/CRATES-LICENSES.txt` has their licence texts. The 213 crates below are the complete dependency graph of librsvg, so the list includes some crates that are not linked for linux/amd64.

<details><summary>Rust crates</summary>

| Crate | Version | Licence |
|---|---|---|
| adler2 | 2.0.1 | 0BSD OR MIT OR Apache-2.0 |
| ahash | 0.8.12 | MIT OR Apache-2.0 |
| aho-corasick | 1.1.5 | Unlicense OR MIT |
| approx | 0.5.1 | Apache-2.0 |
| autocfg | 1.5.1 | Apache-2.0 OR MIT |
| av-data | 0.4.4 | MIT |
| bitflags | 2.13.2 | MIT OR Apache-2.0 |
| bitreader | 0.3.11 | MIT OR Apache-2.0 |
| block | 0.1.6 | MIT |
| byte-slice-cast | 1.2.3 | MIT |
| bytemuck | 1.25.2 | Zlib OR Apache-2.0 OR MIT |
| byteorder | 1.5.0 | Unlicense OR MIT |
| byteorder-lite | 0.1.0 | Unlicense OR MIT |
| bytes | 1.12.1 | MIT |
| cairo-rs | 0.22.9 | MIT |
| cairo-sys-rs | 0.22.9 | MIT |
| cast | 0.3.0 | MIT OR Apache-2.0 |
| cfg-expr | 0.20.9 | MIT OR Apache-2.0 |
| cfg-if | 1.0.5 | MIT OR Apache-2.0 |
| color_quant | 1.1.0 | MIT |
| core_detect | 1.0.0 | MIT/Apache-2.0 |
| crc32fast | 1.5.2 | MIT OR Apache-2.0 |
| crossbeam-deque | 0.8.8 | MIT OR Apache-2.0 |
| crossbeam-epoch | 0.9.21 | MIT OR Apache-2.0 |
| crossbeam-utils | 0.8.23 | MIT OR Apache-2.0 |
| cssparser | 0.37.0 | MPL-2.0 |
| cssparser-color | 0.5.0 | MPL-2.0 |
| cssparser-macros | 0.7.1 | MPL-2.0 |
| data-url | 0.3.2 | MIT OR Apache-2.0 |
| dav1d | 0.11.1 | MIT |
| dav1d-sys | 0.8.3 | MIT |
| derive_more | 2.1.1 | MIT |
| derive_more-impl | 2.1.1 | MIT |
| displaydoc | 0.2.7 | MIT OR Apache-2.0 |
| dlib | 0.5.3 | MIT |
| dtoa | 1.0.11 | MIT OR Apache-2.0 |
| dtoa-short | 0.3.5 | MPL-2.0 |
| either | 1.18.0 | MIT OR Apache-2.0 |
| encoding_rs | 0.8.41 | (Apache-2.0 OR MIT) AND BSD-3-Clause |
| equivalent | 1.0.2 | Apache-2.0 OR MIT |
| fallible_collections | 0.4.9 | MIT/Apache-2.0 |
| fastrand | 2.5.0 | Apache-2.0 OR MIT |
| fdeflate | 0.3.7 | MIT OR Apache-2.0 |
| flate2 | 1.1.10 | MIT OR Apache-2.0 |
| float-cmp | 0.10.0 | MIT |
| form_urlencoded | 1.2.2 | MIT OR Apache-2.0 |
| futures-channel | 0.3.34 | MIT OR Apache-2.0 |
| futures-core | 0.3.34 | MIT OR Apache-2.0 |
| futures-executor | 0.3.34 | MIT OR Apache-2.0 |
| futures-io | 0.3.34 | MIT OR Apache-2.0 |
| futures-macro | 0.3.34 | MIT OR Apache-2.0 |
| futures-task | 0.3.34 | MIT OR Apache-2.0 |
| futures-util | 0.3.34 | MIT OR Apache-2.0 |
| gdk-pixbuf | 0.22.0 | MIT |
| gdk-pixbuf-sys | 0.22.9 | MIT |
| gif | 0.14.2 | MIT OR Apache-2.0 |
| gio | 0.22.9 | MIT |
| gio-sys | 0.22.9 | MIT |
| glam | 0.30.10 | MIT OR Apache-2.0 |
| glam | 0.31.1 | MIT OR Apache-2.0 |
| glam | 0.32.1 | MIT OR Apache-2.0 |
| glam | 0.33.7 | MIT OR Apache-2.0 |
| glib | 0.22.9 | MIT |
| glib-macros | 0.22.9 | MIT |
| glib-sys | 0.22.9 | MIT |
| gobject-sys | 0.22.9 | MIT |
| hashbrown | 0.13.2 | MIT OR Apache-2.0 |
| hashbrown | 0.17.1 | MIT OR Apache-2.0 |
| heck | 0.5.0 | MIT OR Apache-2.0 |
| icu_collections | 2.3.0 | Unicode-3.0 |
| icu_locale_core | 2.3.0 | Unicode-3.0 |
| icu_normalizer | 2.3.0 | Unicode-3.0 |
| icu_normalizer_data | 2.3.0 | Unicode-3.0 |
| icu_properties | 2.3.0 | Unicode-3.0 |
| icu_properties_data | 2.3.0 | Unicode-3.0 |
| icu_provider | 2.3.1 | Unicode-3.0 |
| idna | 1.1.0 | MIT OR Apache-2.0 |
| idna_adapter | 1.2.2 | Apache-2.0 OR MIT |
| image | 0.25.10 | MIT OR Apache-2.0 |
| image-webp | 0.2.4 | MIT OR Apache-2.0 |
| indexmap | 2.14.2 | Apache-2.0 OR MIT |
| itertools | 0.15.0 | MIT OR Apache-2.0 |
| itoa | 1.0.18 | MIT OR Apache-2.0 |
| language-tags | 0.3.2 | MIT/Apache-2.0 |
| lazy_static | 1.5.0 | MIT OR Apache-2.0 |
| libc | 0.2.189 | MIT OR Apache-2.0 |
| libloading | 0.8.9 | ISC |
| litemap | 0.8.3 | Unicode-3.0 |
| locale_config | 0.3.0 | MIT |
| lock_api | 0.4.14 | MIT OR Apache-2.0 |
| log | 0.4.34 | MIT OR Apache-2.0 |
| malloc_buf | 0.0.6 | MIT |
| markup5ever | 0.39.0 | MIT OR Apache-2.0 |
| matrixmultiply | 0.3.11 | MIT/Apache-2.0 |
| memchr | 2.8.3 | Unlicense OR MIT |
| miniz_oxide | 0.8.9 | MIT OR Zlib OR Apache-2.0 |
| miniz_oxide | 0.9.1 | MIT OR Zlib OR Apache-2.0 |
| moxcms | 0.8.1 | BSD-3-Clause OR Apache-2.0 |
| mp4parse | 0.17.0 | MPL-2.0 |
| multiversion | 0.9.0 | MIT OR Apache-2.0 |
| multiversion-macros | 0.9.0 | MIT OR Apache-2.0 |
| multiversion_no_op | 1.0.0 | Apache-2.0 OR MIT |
| mutants | 0.0.4 | MIT |
| nalgebra | 0.35.0 | Apache-2.0 |
| nalgebra-macros | 0.3.0 | Apache-2.0 |
| new_debug_unreachable | 1.0.6 | MIT |
| num-bigint | 0.4.8 | MIT OR Apache-2.0 |
| num-complex | 0.4.6 | MIT OR Apache-2.0 |
| num-derive | 0.4.2 | MIT OR Apache-2.0 |
| num-integer | 0.1.47 | MIT OR Apache-2.0 |
| num-rational | 0.4.2 | MIT OR Apache-2.0 |
| num-traits | 0.2.19 | MIT OR Apache-2.0 |
| objc | 0.2.7 | MIT |
| objc-foundation | 0.1.1 | MIT |
| objc_id | 0.1.1 | MIT |
| once_cell | 1.21.4 | MIT OR Apache-2.0 |
| pango | 0.22.9 | MIT |
| pango-sys | 0.22.9 | MIT |
| pangocairo | 0.22.9 | MIT |
| pangocairo-sys | 0.22.9 | MIT |
| parking_lot | 0.12.5 | MIT OR Apache-2.0 |
| parking_lot_core | 0.9.12 | MIT OR Apache-2.0 |
| percent-encoding | 2.3.2 | MIT OR Apache-2.0 |
| phf | 0.13.1 | MIT |
| phf_codegen | 0.13.1 | MIT |
| phf_generator | 0.13.1 | MIT |
| phf_macros | 0.13.1 | MIT |
| phf_shared | 0.13.1 | MIT |
| phf_shared | 0.14.0 | MIT |
| pin-project-lite | 0.2.17 | Apache-2.0 OR MIT |
| pkg-config | 0.3.34 | MIT OR Apache-2.0 |
| png | 0.18.1 | MIT OR Apache-2.0 |
| potential_utf | 0.1.6 | Unicode-3.0 |
| precomputed-hash | 0.1.1 | MIT |
| proc-macro2 | 1.0.107 | MIT OR Apache-2.0 |
| pxfm | 0.1.30 | BSD-3-Clause OR Apache-2.0 |
| quick-error | 2.0.1 | MIT/Apache-2.0 |
| quote | 1.0.47 | MIT OR Apache-2.0 |
| rawpointer | 0.2.1 | MIT/Apache-2.0 |
| rayon | 1.12.0 | MIT OR Apache-2.0 |
| rayon-core | 1.13.0 | MIT OR Apache-2.0 |
| rctree | 0.6.0 | MIT |
| redox_syscall | 0.5.18 | MIT |
| regex | 1.13.1 | MIT OR Apache-2.0 |
| regex-automata | 0.4.18 | MIT OR Apache-2.0 |
| regex-syntax | 0.8.11 | MIT OR Apache-2.0 |
| rgb | 0.8.53 | MIT |
| rustc-hash | 2.1.3 | Apache-2.0 OR MIT |
| rustc_version | 0.4.1 | MIT OR Apache-2.0 |
| rustversion | 1.0.23 | MIT OR Apache-2.0 |
| safe_arch | 1.2.0 | Zlib OR Apache-2.0 OR MIT |
| scopeguard | 1.2.0 | MIT OR Apache-2.0 |
| selectors | 0.40.0 | MPL-2.0 |
| semver | 1.0.28 | MIT OR Apache-2.0 |
| serde | 1.0.229 | MIT OR Apache-2.0 |
| serde_core | 1.0.229 | MIT OR Apache-2.0 |
| serde_derive | 1.0.229 | MIT OR Apache-2.0 |
| serde_spanned | 1.1.1 | MIT OR Apache-2.0 |
| servo_arc | 0.4.3 | MIT OR Apache-2.0 |
| simba | 0.10.2 | Apache-2.0 |
| simd-adler32 | 0.3.10 | MIT |
| simdutf8 | 0.1.5 | MIT OR Apache-2.0 |
| siphasher | 1.0.3 | MIT/Apache-2.0 |
| slab | 0.4.12 | MIT |
| smallvec | 1.16.1 | MIT OR Apache-2.0 |
| stable_deref_trait | 1.2.1 | MIT OR Apache-2.0 |
| static_assertions | 1.1.0 | MIT OR Apache-2.0 |
| string_cache | 0.10.0 | MIT OR Apache-2.0 |
| string_cache | 0.9.0 | MIT OR Apache-2.0 |
| string_cache_codegen | 0.6.1 | MIT OR Apache-2.0 |
| syn | 2.0.119 | MIT OR Apache-2.0 |
| syn | 3.0.6 | MIT OR Apache-2.0 |
| synstructure | 0.14.0 | MIT |
| system-deps | 7.0.8 | MIT OR Apache-2.0 |
| system-deps | 9.0.0 | MIT OR Apache-2.0 |
| target-lexicon | 0.13.5 | Apache-2.0 WITH LLVM-exception |
| tendril | 0.5.1 | MIT OR Apache-2.0 |
| tinystr | 0.8.4 | Unicode-3.0 |
| tinyvec | 1.13.3 | Zlib OR Apache-2.0 OR MIT |
| toml | 1.1.6+spec-1.1.0 | MIT OR Apache-2.0 |
| toml_datetime | 1.1.1+spec-1.1.0 | MIT OR Apache-2.0 |
| toml_parser | 1.1.3+spec-1.1.0 | MIT OR Apache-2.0 |
| toml_writer | 1.1.2+spec-1.1.0 | MIT OR Apache-2.0 |
| typenum | 1.20.1 | MIT OR Apache-2.0 |
| unicode-ident | 1.0.26 | (MIT OR Apache-2.0) AND Unicode-3.0 |
| url | 2.5.8 | MIT OR Apache-2.0 |
| utf8_iter | 1.0.4 | Apache-2.0 OR MIT |
| version-compare | 0.2.1 | MIT |
| version_check | 0.9.5 | MIT/Apache-2.0 |
| web_atoms | 0.2.6 | MIT OR Apache-2.0 |
| weezl | 0.1.12 | MIT OR Apache-2.0 |
| wide | 1.7.1 | Zlib OR Apache-2.0 OR MIT |
| winapi | 0.3.9 | MIT/Apache-2.0 |
| winapi-i686-pc-windows-gnu | 0.4.0 | MIT/Apache-2.0 |
| winapi-x86_64-pc-windows-gnu | 0.4.0 | MIT/Apache-2.0 |
| windows-link | 0.2.1 | MIT OR Apache-2.0 |
| windows-sys | 0.61.2 | MIT OR Apache-2.0 |
| winnow | 1.0.4 | MIT |
| writeable | 0.6.4 | Unicode-3.0 |
| xml5ever | 0.39.0 | MIT OR Apache-2.0 |
| yeslogic-fontconfig-sys | 6.0.1 | MIT |
| yoke | 0.8.3 | Unicode-3.0 |
| yoke-derive | 0.8.3 | Unicode-3.0 |
| zerocopy | 0.8.57 | BSD-2-Clause OR Apache-2.0 OR MIT |
| zerocopy-derive | 0.8.57 | BSD-2-Clause OR Apache-2.0 OR MIT |
| zerofrom | 0.1.8 | Unicode-3.0 |
| zerofrom-derive | 0.1.8 | Unicode-3.0 |
| zerotrie | 0.2.5 | Unicode-3.0 |
| zerovec | 0.11.8 | Unicode-3.0 |
| zerovec-derive | 0.11.6 | Unicode-3.0 |
| zlib-rs | 0.6.8 | Zlib |
| zune-core | 0.5.3 | MIT OR Apache-2.0 OR Zlib |
| zune-jpeg | 0.5.15 | MIT OR Apache-2.0 OR Zlib |

</details>

### Your rights for the LGPL libraries

- You may modify these libraries and use your modified version with SacaCuenta.
- You may reverse engineer SacaCuenta to debug such modifications.
- `sharp` loads `libvips-cpp.so.8.18.7` dynamically. You can replace it with a compatible build in a derived image:

```dockerfile
FROM ghcr.io/devilrob/sacacuenta:1.0.0
COPY libvips-cpp.so.8.18.7 /app/node_modules/@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.7
```

The source archive (section 5) explains how to build it.

## 4. Node.js and Debian

- Node.js 24.21.0: `/usr/local/LICENSE` in the image, which also covers the components built into Node.js.
- The base image is `node:24.21.0-bookworm-slim` (`sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6`), Debian 12.15. Its lower layers also contain npm 11.19.0 (Artistic-2.0), Corepack and Yarn 1.22.22, unmodified and with the licence files that their publishers include. SacaCuenta removes them from the final file system, but they are still distributed in those layers.
- npm contains 143 packages. For the four that have no licence file of their own, the texts are in `licenses/npm-cli/`:

  | Package | Version | Licence | Holder | Text |
  |---|---|---|---|---|
  | `@npmcli/agent` | 4.0.2 | ISC | GitHub Inc. | `npmcli-agent.txt` |
  | `@sigstore/verify` | 3.1.1 | Apache-2.0 | The Sigstore Authors | `sigstore-verify.txt` |
  | `spdx-exceptions` | 2.5.0 | CC-BY-3.0 | Linux Foundation and its Contributors | `spdx-exceptions.txt` |
  | `spdx-license-ids` | 3.0.23 | CC0-1.0 | Shinnosuke Watanabe | `spdx-license-ids.txt` |

- Corepack 0.36.0 and Yarn 1.22.22 are single-file bundles that contain other npm packages. The 271 packages and their licence texts are in `licenses/corepack-yarn/THIRD-PARTY-LICENSES.txt`.
- 88 Debian packages. Their copyright files are in `/usr/share/doc/<package>/copyright` in the image, and the common licence texts in `/usr/share/common-licenses/`. Many are under the GPL or LGPL. No Debian package was modified. GNU Bash is removed from the final file system but remains in a lower layer, so it is listed too.

<details><summary>Debian packages</summary>

| Package | Version | Source package | Source version |
|---|---|---|---|
| adduser | 3.134 | adduser | 3.134 |
| apt | 2.6.1 | apt | 2.6.1 |
| base-files | 12.4+deb12u15 | base-files | 12.4+deb12u15 |
| base-passwd | 3.6.1 | base-passwd | 3.6.1 |
| bash | 5.2.15-2+b13 | bash | 5.2.15-2 |
| bsdutils | 1:2.38.1-5+deb12u3 | util-linux | 2.38.1-5+deb12u3 |
| coreutils | 9.1-1 | coreutils | 9.1-1 |
| dash | 0.5.12-2 | dash | 0.5.12-2 |
| debconf | 1.5.82 | debconf | 1.5.82 |
| debian-archive-keyring | 2023.3+deb12u2 | debian-archive-keyring | 2023.3+deb12u2 |
| debianutils | 5.7-0.5~deb12u1 | debianutils | 5.7-0.5~deb12u1 |
| diffutils | 1:3.8-4 | diffutils | 1:3.8-4 |
| dpkg | 1.21.23 | dpkg | 1.21.23 |
| e2fsprogs | 1.47.0-2+b2 | e2fsprogs | 1.47.0-2 |
| findutils | 4.9.0-4 | findutils | 4.9.0-4 |
| gcc-12-base | 12.2.0-14+deb12u1 | gcc-12 | 12.2.0-14+deb12u1 |
| gpgv | 2.2.40-1.1+deb12u2 | gnupg2 | 2.2.40-1.1+deb12u2 |
| grep | 3.8-5 | grep | 3.8-5 |
| gzip | 1.12-1 | gzip | 1.12-1 |
| hostname | 3.23+nmu1 | hostname | 3.23+nmu1 |
| init-system-helpers | 1.65.2+deb12u1 | init-system-helpers | 1.65.2+deb12u1 |
| libacl1 | 2.3.1-3 | acl | 2.3.1-3 |
| libapt-pkg6.0 | 2.6.1 | apt | 2.6.1 |
| libattr1 | 1:2.5.1-4 | attr | 1:2.5.1-4 |
| libaudit-common | 1:3.0.9-1 | audit | 1:3.0.9-1 |
| libaudit1 | 1:3.0.9-1 | audit | 1:3.0.9-1 |
| libblkid1 | 2.38.1-5+deb12u3 | util-linux | 2.38.1-5+deb12u3 |
| libbz2-1.0 | 1.0.8-5+b1 | bzip2 | 1.0.8-5 |
| libc-bin | 2.36-9+deb12u14 | glibc | 2.36-9+deb12u14 |
| libc6 | 2.36-9+deb12u14 | glibc | 2.36-9+deb12u14 |
| libcap-ng0 | 0.8.3-1+b3 | libcap-ng | 0.8.3-1 |
| libcap2 | 1:2.66-4+deb12u3+b1 | libcap2 | 1:2.66-4+deb12u3 |
| libcom-err2 | 1.47.0-2+b2 | e2fsprogs | 1.47.0-2 |
| libcrypt1 | 1:4.4.33-2 | libxcrypt | 1:4.4.33-2 |
| libdb5.3 | 5.3.28+dfsg2-1 | db5.3 | 5.3.28+dfsg2-1 |
| libdebconfclient0 | 0.270 | cdebconf | 0.270 |
| libext2fs2 | 1.47.0-2+b2 | e2fsprogs | 1.47.0-2 |
| libffi8 | 3.4.4-1 | libffi | 3.4.4-1 |
| libgcc-s1 | 12.2.0-14+deb12u1 | gcc-12 | 12.2.0-14+deb12u1 |
| libgcrypt20 | 1.10.1-3+deb12u1 | libgcrypt20 | 1.10.1-3+deb12u1 |
| libgmp10 | 2:6.2.1+dfsg1-1.1 | gmp | 2:6.2.1+dfsg1-1.1 |
| libgnutls30 | 3.7.9-2+deb12u7 | gnutls28 | 3.7.9-2+deb12u7 |
| libgpg-error0 | 1.46-1 | libgpg-error | 1.46-1 |
| libhogweed6 | 3.8.1-2 | nettle | 3.8.1-2 |
| libidn2-0 | 2.3.3-1+b1 | libidn2 | 2.3.3-1 |
| liblz4-1 | 1.9.4-1 | lz4 | 1.9.4-1 |
| liblzma5 | 5.4.1-1+deb12u2 | xz-utils | 5.4.1-1+deb12u2 |
| libmd0 | 1.0.4-2 | libmd | 1.0.4-2 |
| libmount1 | 2.38.1-5+deb12u3 | util-linux | 2.38.1-5+deb12u3 |
| libnettle8 | 3.8.1-2 | nettle | 3.8.1-2 |
| libp11-kit0 | 0.24.1-2 | p11-kit | 0.24.1-2 |
| libpam-modules | 1.5.2-6+deb12u2 | pam | 1.5.2-6+deb12u2 |
| libpam-modules-bin | 1.5.2-6+deb12u2 | pam | 1.5.2-6+deb12u2 |
| libpam-runtime | 1.5.2-6+deb12u2 | pam | 1.5.2-6+deb12u2 |
| libpam0g | 1.5.2-6+deb12u2 | pam | 1.5.2-6+deb12u2 |
| libpcre2-8-0 | 10.42-1+deb12u1 | pcre2 | 10.42-1+deb12u1 |
| libseccomp2 | 2.5.4-1+deb12u1 | libseccomp | 2.5.4-1+deb12u1 |
| libselinux1 | 3.4-1+b6 | libselinux | 3.4-1 |
| libsemanage-common | 3.4-1 | libsemanage | 3.4-1 |
| libsemanage2 | 3.4-1+b5 | libsemanage | 3.4-1 |
| libsepol2 | 3.4-2.1 | libsepol | 3.4-2.1 |
| libsmartcols1 | 2.38.1-5+deb12u3 | util-linux | 2.38.1-5+deb12u3 |
| libss2 | 1.47.0-2+b2 | e2fsprogs | 1.47.0-2 |
| libstdc++6 | 12.2.0-14+deb12u1 | gcc-12 | 12.2.0-14+deb12u1 |
| libsystemd0 | 252.39-1~deb12u2 | systemd | 252.39-1~deb12u2 |
| libtasn1-6 | 4.19.0-2+deb12u1 | libtasn1-6 | 4.19.0-2+deb12u1 |
| libtinfo6 | 6.4-4 | ncurses | 6.4-4 |
| libudev1 | 252.39-1~deb12u2 | systemd | 252.39-1~deb12u2 |
| libunistring2 | 1.0-2 | libunistring | 1.0-2 |
| libuuid1 | 2.38.1-5+deb12u3 | util-linux | 2.38.1-5+deb12u3 |
| libxxhash0 | 0.8.1-1 | xxhash | 0.8.1-1 |
| libzstd1 | 1.5.4+dfsg2-5 | libzstd | 1.5.4+dfsg2-5 |
| login | 1:4.13+dfsg1-1+deb12u2 | shadow | 1:4.13+dfsg1-1+deb12u2 |
| logsave | 1.47.0-2+b2 | e2fsprogs | 1.47.0-2 |
| mawk | 1.3.4.20200120-3.1 | mawk | 1.3.4.20200120-3.1 |
| mount | 2.38.1-5+deb12u3 | util-linux | 2.38.1-5+deb12u3 |
| ncurses-base | 6.4-4 | ncurses | 6.4-4 |
| ncurses-bin | 6.4-4 | ncurses | 6.4-4 |
| passwd | 1:4.13+dfsg1-1+deb12u2 | shadow | 1:4.13+dfsg1-1+deb12u2 |
| perl-base | 5.36.0-7+deb12u3 | perl | 5.36.0-7+deb12u3 |
| sed | 4.9-1+deb12u1 | sed | 4.9-1+deb12u1 |
| sysvinit-utils | 3.06-4 | sysvinit | 3.06-4 |
| tar | 1.34+dfsg-1.2+deb12u1 | tar | 1.34+dfsg-1.2+deb12u1 |
| tzdata | 2026b-0+deb12u1 | tzdata | 2026b-0+deb12u1 |
| usr-is-merged | 37~deb12u1 | usrmerge | 37~deb12u1 |
| util-linux | 2.38.1-5+deb12u3 | util-linux | 2.38.1-5+deb12u3 |
| util-linux-extra | 2.38.1-5+deb12u3 | util-linux | 2.38.1-5+deb12u3 |
| zlib1g | 1:1.2.13.dfsg-1 | zlib | 1:1.2.13.dfsg-1 |

</details>

## 5. Corresponding source

The file `sacacuenta-1.0.0-third-party-source.tar`, published with the SacaCuenta 1.0.0 release at <https://github.com/devilrob/sacacuenta/releases/tag/v1.0.0>, contains:

- the source of every library in section 3, the patches that sharp-libvips applies, and its build recipe;
- the source of the Rust crates in the librsvg lock file;
- the exact Debian source packages for the packages in section 4;
- a `README.md` with build and replacement instructions, and SHA-256 checksums.

It is offered at no charge and stays available for as long as the image is offered.
