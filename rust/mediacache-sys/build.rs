use std::env;
use std::path::{Path, PathBuf};

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let source_dir = env::var_os("MEDIACACHE_SRC_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest_dir.join("../../native/libmediacache"));

    println!("cargo:rerun-if-env-changed=MEDIACACHE_LIB_DIR");
    println!("cargo:rerun-if-env-changed=MEDIACACHE_SRC_DIR");
    println!("cargo:rerun-if-env-changed=FETCHCONTENT_SOURCE_DIR_NLOHMANN_JSON");

    match env::var_os("MEDIACACHE_LIB_DIR") {
        Some(lib_dir) => println!("cargo:rustc-link-search=native={}", PathBuf::from(lib_dir).display()),
        None => build_from_source(&source_dir),
    }

    if cfg!(feature = "curl") {
        println!("cargo:rustc-link-lib=static=mediacache_curl_http");
        println!("cargo:rustc-link-lib=curl");
    }
    println!("cargo:rustc-link-lib=static=mediacache");
    link_platform_libraries();

    println!("cargo:include={}", source_dir.join("include").display());
    generate_bindings(&source_dir);
}

fn build_from_source(source_dir: &Path) {
    for dir in ["include", "src"] {
        println!("cargo:rerun-if-changed={}", source_dir.join(dir).display());
    }
    println!("cargo:rerun-if-changed={}", source_dir.join("CMakeLists.txt").display());

    let mut config = cmake::Config::new(source_dir);
    config
        .define("MC_BUILD_TESTS", "OFF")
        .define("MC_INSTALL", "ON")
        .define("MC_BUILD_SHARED", "OFF")
        .define("MC_BUILD_CURL_HTTP", if cfg!(feature = "curl") { "ON" } else { "OFF" })
        .define("CMAKE_INSTALL_LIBDIR", "lib")
        .profile("Release");
    // Offline builds point the pinned nlohmann_json fetch at a local checkout.
    if let Some(dir) = env::var_os("FETCHCONTENT_SOURCE_DIR_NLOHMANN_JSON") {
        config.define("FETCHCONTENT_SOURCE_DIR_NLOHMANN_JSON", dir);
    }
    let install_dir = config.build();
    println!("cargo:rustc-link-search=native={}", install_dir.join("lib").display());
}

fn link_platform_libraries() {
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    match target_os.as_str() {
        "macos" | "ios" => {
            println!("cargo:rustc-link-lib=c++");
            println!("cargo:rustc-link-lib=framework=Foundation");
        }
        "android" => println!("cargo:rustc-link-lib=c++_shared"),
        "windows" if target_env == "msvc" => {}
        _ => {
            println!("cargo:rustc-link-lib=stdc++");
            println!("cargo:rustc-link-lib=pthread");
        }
    }
}

#[cfg(feature = "generate-bindings")]
fn generate_bindings(source_dir: &Path) {
    let include_dir = source_dir.join("include");
    let bindings = bindgen::Builder::default()
        .header("wrapper.h")
        .clang_arg(format!("-I{}", include_dir.display()))
        .allowlist_function("mc_.*")
        .allowlist_type("mc_.*")
        .allowlist_var("MC_.*")
        .layout_tests(false)
        .derive_default(true)
        .generate_comments(false)
        .parse_callbacks(Box::new(bindgen::CargoCallbacks::new()))
        .generate()
        .expect("bindgen could not parse mediacache.h");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap()).join("bindings.rs");
    bindings.write_to_file(&out).expect("could not write bindings.rs");
    // `make gen-rust-bindings` / `check-rust-bindings` read a copy from here.
    println!("cargo:rerun-if-env-changed=MEDIACACHE_BINDINGS_OUT");
    if let Some(copy) = env::var_os("MEDIACACHE_BINDINGS_OUT") {
        std::fs::copy(&out, copy).expect("could not copy bindings.rs");
    }
}

#[cfg(not(feature = "generate-bindings"))]
fn generate_bindings(_source_dir: &Path) {}
