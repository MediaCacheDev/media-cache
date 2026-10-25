fn main() {
    let include = std::env::var("DEP_MEDIACACHE_INCLUDE").expect("mediacache-sys exports its include directory");
    println!("cargo:rerun-if-changed=native/providers.cpp");
    cc::Build::new()
        .cpp(true)
        .std("c++17")
        .include(include)
        .file("native/providers.cpp")
        .compile("providers");
}
