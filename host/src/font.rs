//! The system font (PocketJS docs/SYSTEM-FONT.md): the glyphs of whole
//! character sets, for every character the shell and the apps name only at
//! run time. Two font packs lie beside the shell's package, baked for this
//! device's density by tools/fonts.ts: `shell.font`, whose Latin and icons
//! are the shell's monospaced face, and `apps.font`, whose Latin is the
//! applets'. They are mapped, not read: a page of a pack takes memory once a
//! character on it is drawn, and every app draws from one mapping.
use pocket_runtime::Runtime;
use std::{fs::File, io, os::fd::AsRawFd, path::Path, rc::Rc};

pub type Pack = Rc<dyn AsRef<[u8]>>;

/// A read-only file installed by atomic rename. The f9900 shell bundle
/// follows the same update protocol as the fonts.
pub(crate) struct Mapped {
    at: *const u8,
    len: usize,
}

impl Mapped {
    pub(crate) fn open(path: &Path, limit: usize) -> io::Result<Self> {
        let file = File::open(path)?;
        let len = usize::try_from(file.metadata()?.len()).map_err(io::Error::other)?;
        if len > limit {
            return Err(io::Error::other("file too large to map"));
        }
        // the mapping outlives the descriptor; the file is replaced by a rename, never rewritten
        let at = unsafe { libc::mmap(std::ptr::null_mut(), len, libc::PROT_READ, libc::MAP_PRIVATE, file.as_raw_fd(), 0) };
        if at == libc::MAP_FAILED {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { at: at.cast(), len })
    }
}

impl AsRef<[u8]> for Mapped {
    fn as_ref(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.at, self.len) }
    }
}

impl Drop for Mapped {
    fn drop(&mut self) {
        unsafe { libc::munmap(self.at as *mut _, self.len) };
    }
}

/// The pack `name` beside the shell's `package`. Without it the program runs
/// and draws a box for each character its packages did not bake.
pub fn beside(package: &Path, name: &str) -> Option<Pack> {
    let path = package.with_file_name(name);
    match Mapped::open(&path, isize::MAX as usize) {
        Ok(pack) => Some(Rc::new(pack)),
        Err(failure) => {
            eprintln!("omarchy-pocket-host: {}: {failure}", path.display());
            None
        }
    }
}

/// Gives a program its system font, before it boots.
pub fn give(runtime: &mut Runtime, pack: &Option<Pack>) {
    if let Some(pack) = pack {
        if let Err(failure) = runtime.set_system_font(pack.clone()) {
            eprintln!("omarchy-pocket-host: the system font: {failure:?}");
        }
    }
}
