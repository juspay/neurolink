//! With the `embed` feature, lists the repository's provider JSON files as
//! `include_str!` entries. The files are read where they are, never copied.

use std::fmt::Write as _;
use std::path::PathBuf;
use std::{env, fs};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-changed=build.rs");
    if env::var_os("CARGO_FEATURE_EMBED").is_none() {
        return Ok(());
    }
    let providers = PathBuf::from(env::var("CARGO_MANIFEST_DIR")?)
        .join("../../src/lib/providers")
        .canonicalize()?;
    let mut list = String::from("&[\n");
    for folder in ["catalog", "catalog/chat", "rules"] {
        let dir = providers.join(folder);
        println!("cargo:rerun-if-changed={}", dir.display());
        let mut files = Vec::new();
        for entry in fs::read_dir(&dir)? {
            let path = entry?.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name.ends_with(".json") && !name.ends_with(".schema.json") {
                files.push((format!("{folder}/{name}"), path));
            }
        }
        files.sort();
        for (name, path) in files {
            println!("cargo:rerun-if-changed={}", path.display());
            writeln!(
                list,
                "    ({name:?}, include_str!({:?})),",
                path.display().to_string()
            )?;
        }
    }
    list.push(']');
    fs::write(
        PathBuf::from(env::var("OUT_DIR")?).join("embedded.rs"),
        list,
    )?;
    Ok(())
}
