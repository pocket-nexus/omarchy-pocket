//! The f9900 shell's package and the immutable QuickJS __pak buffer share
//! one file mapping. Each owns a reference, so either can be dropped first.
use crate::font::Mapped;
use pocket_drivers::{PackageBytes, PackageSource, PackageStorage, SourceError};
use pocket_guest_rquickjs::RquickjsGuest;
use pocket_runtime::{Guest, GuestEnvironment, OpContext, RuntimeError};
use rquickjs::{ArrayBuffer, ArrayBufferSource};
use std::{io, ops::Range, path::Path, rc::Rc};

#[derive(Clone)]
pub struct Bundle(Rc<Mapped>);

impl PackageStorage for Bundle {
    fn bytes(&self) -> &[u8] {
        self.0.as_ref().as_ref()
    }
}

impl PackageSource for Bundle {
    fn length(&self) -> Result<usize, SourceError> {
        Ok(self.bytes().len())
    }

    // Leave verified() false. PocketJS admits and hashes the mapped bytes.
    fn take_bytes(&mut self) -> Result<PackageBytes, SourceError> {
        Ok(PackageBytes::Foreign(Box::new(self.clone())))
    }

    fn range(&mut self, offset: usize, out: &mut [u8]) -> Result<usize, SourceError> {
        let bytes = self.bytes().get(offset..).ok_or(SourceError::OutOfBounds)?;
        let n = out.len().min(bytes.len());
        out[..n].copy_from_slice(&bytes[..n]);
        Ok(n)
    }
}

impl Bundle {
    #[cfg_attr(target_os = "android", allow(dead_code))]
    pub fn open(path: &Path, limit: usize) -> io::Result<Self> {
        Ok(Self(Rc::new(Mapped::open(path, limit)?)))
    }

    fn pak(&self, bytes: &[u8]) -> Option<Pak> {
        let start = (bytes.as_ptr() as usize).checked_sub(self.bytes().as_ptr() as usize)?;
        let range = start..start.checked_add(bytes.len())?;
        self.bytes().get(range.clone())?;
        Some(Pak(self.clone(), range))
    }

    pub fn initialize(
        &self,
        guest: &mut RquickjsGuest,
        ops: OpContext,
        env: &GuestEnvironment<'_>,
    ) -> Result<(), RuntimeError> {
        // Keep the guest's normal copy if the runtime ever supplies a
        // separately decoded pack. Never give JS a borrowed slice.
        let Some(pak) = self.pak(env.pak).filter(|p| !p.is_empty()) else {
            return guest.initialize(ops, env);
        };
        guest.initialize(ops, &GuestEnvironment { pak: &[], ..*env })?;
        guest
            .with(|ctx| {
                let buffer = ArrayBuffer::from_source_immutable(ctx.clone(), pak)?;
                ctx.globals().set("__pak", buffer)
            })
            .ok_or(RuntimeError::Guest)?
            .map_err(|_| RuntimeError::Guest)
    }
}

struct Pak(Bundle, Range<usize>);

// SAFETY: the checked range lies inside a read-only mapping kept alive by
// the Rc even across moves. Only used with from_source_immutable.
unsafe impl ArrayBufferSource for Pak {
    fn as_ptr(&self) -> *mut u8 {
        self.0.bytes()[self.1.clone()].as_ptr().cast_mut()
    }

    fn len(&self) -> usize {
        self.1.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mount(source: &Bundle, bytes: &[u8]) -> RquickjsGuest {
        let mut guest = RquickjsGuest::default();
        let env = GuestEnvironment {
            host: "f9900",
            host_abi: pocket_spec::BINDING_GENERATION,
            tick_hz: 60,
            sim_hz: 60,
            viewport: [360, 270],
            auxiliary_viewport: None,
            auxiliary_root: 0,
            raster_density: 2,
            heap_limit: 0,
            pak: bytes,
            worker_javascript: &[],
            assets: None,
        };
        source
            .initialize(&mut guest, OpContext::from_ui(Default::default()), &env)
            .unwrap();
        guest
    }

    #[test]
    fn native_and_js_share_only_the_admitted_section() {
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert!(Bundle::open(&file, 1).is_err());
        let mut source = Bundle::open(&file, 1024 * 1024).unwrap();
        assert!(!source.verified());
        let native = source.take_bytes().unwrap();
        let section = &native.as_ref()[1..8];
        let guest = mount(&source, section);
        let address = section.as_ptr();
        let expected = section.to_vec();
        drop(source);
        drop(native);
        guest
            .with(|ctx| {
                let buffer: ArrayBuffer = ctx.globals().get("__pak").unwrap();
                assert_eq!(buffer.as_raw().unwrap().as_ptr().cast::<u8>(), address.cast_mut());
                assert!(ctx.eval::<(), _>("new DataView(__pak).setUint8(0, 0)").is_err());
                ctx.catch();
                assert_eq!(
                    ctx.eval::<Vec<u8>, _>("Array.from(new Uint8Array(__pak))").unwrap(),
                    expected
                );
            })
            .unwrap();
    }

    #[test]
    fn a_separate_pack_is_copied_and_an_empty_one_is_absent() {
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        let source = Bundle::open(&file, 1024 * 1024).unwrap();
        let mut bytes = vec![7, 42];
        let guest = mount(&source, &bytes);
        bytes.fill(0);
        guest
            .with(|ctx| assert_eq!(ctx.eval::<u32, _>("new Uint8Array(__pak)[1]").unwrap(), 42))
            .unwrap();
        mount(&source, &[])
            .with(|ctx| assert!(!ctx.globals().contains_key("__pak").unwrap()))
            .unwrap();
    }
}
