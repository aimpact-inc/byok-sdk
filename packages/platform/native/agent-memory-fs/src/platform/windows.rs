use std::ffi::{OsStr, OsString, c_void};
use std::fs::File;
use std::io;
use std::mem::{offset_of, size_of, size_of_val};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, IntoRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};

use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem as nt;
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Storage::FileSystem as win;
use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;
use windows_sys::core::BOOL;

use super::{Access, Entry, Identity, Kind, Metadata, dot, unsafe_entry};
use crate::protocol::Failure;

const SHARE: u32 = win::FILE_SHARE_READ | win::FILE_SHARE_WRITE | win::FILE_SHARE_DELETE;
const OPEN_OPTIONS: u32 = nt::FILE_OPEN_FOR_BACKUP_INTENT | nt::FILE_SYNCHRONOUS_IO_NONALERT | nt::FILE_OPEN_REPARSE_POINT;
const STAT_ACCESS: u32 = win::SYNCHRONIZE | win::READ_CONTROL | win::FILE_READ_ATTRIBUTES | win::FILE_READ_EA;
const RELATIVE_ATTRIBUTES: u32 = OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE;

pub(crate) struct Directory(OwnedHandle);

fn nt_result(status: NTSTATUS) -> io::Result<()> {
    if status == 0 {
        return Ok(());
    }
    // SAFETY: the conversion takes the numerical NTSTATUS without dereferencing memory.
    Err(io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32))
}

fn win_result(ok: BOOL) -> io::Result<()> {
    if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

fn open_absolute(path: &Path, access: u32, share: u32, follow: bool) -> io::Result<OwnedHandle> {
    let mut name: Vec<_> = path.as_os_str().encode_wide().collect();
    if name.contains(&0) {
        return Err(unsafe_entry());
    }
    // The extended DOS namespace preserves literal names and long paths.
    if !name.starts_with(&[92, 92, 63, 92]) && !name.starts_with(&[92, 92, 46, 92]) {
        name.push(0);
        // SAFETY: NUL-terminated input with no output buffer on the size query.
        let needed = unsafe { win::GetFullPathNameW(name.as_ptr(), 0, null_mut(), null_mut()) };
        if needed == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut full = vec![0; needed as usize];
        // SAFETY: NUL-terminated input and sized writable output, with no file-part pointer.
        let written = unsafe { win::GetFullPathNameW(name.as_ptr(), needed, full.as_mut_ptr(), null_mut()) };
        if written == 0 || written >= needed {
            return Err(io::Error::last_os_error());
        }
        full.truncate(written as usize);
        name = if full.starts_with(&[92, 92]) {
            r"\\?\UNC\".encode_utf16().chain(full[2..].iter().copied()).collect()
        } else {
            r"\\?\".encode_utf16().chain(full).collect()
        };
    }
    name.push(0);
    let flags = win::FILE_FLAG_BACKUP_SEMANTICS | if follow { 0 } else { win::FILE_FLAG_OPEN_REPARSE_POINT };
    // SAFETY: the wide string is terminated, and the call does not retain it.
    let raw = unsafe { win::CreateFileW(name.as_ptr(), access, share, null(), win::OPEN_EXISTING, flags, null_mut()) };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a successful CreateFileW gives this caller a unique owned handle.
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

fn relative_attributes<T>(parent: &OwnedHandle, name: &OsStr, flags: u32, f: impl FnOnce(&OBJECT_ATTRIBUTES) -> T) -> io::Result<T> {
    let mut wide: Vec<_> = if name == dot() { Vec::new() } else { name.encode_wide().collect() };
    if wide.contains(&0) || wide.iter().any(|&c| matches!(c, 47 | 58 | 63 | 92)) {
        return Err(unsafe_entry());
    }
    let len = wide.len().checked_mul(2).and_then(|len| u16::try_from(len).ok()).ok_or_else(unsafe_entry)?;
    let mut unicode = UNICODE_STRING {
        Length: len,
        MaximumLength: len,
        Buffer: if len == 0 { null_mut() } else { wide.as_mut_ptr() },
    };
    let attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent.as_raw_handle(),
        ObjectName: &mut unicode,
        Attributes: flags,
        SecurityDescriptor: null_mut(),
        SecurityQualityOfService: null_mut(),
    };
    Ok(f(&attributes))
}

fn create_relative(parent: &OwnedHandle, name: &OsStr, access: u32, options: u32, disposition: u32, attrs: u32) -> io::Result<OwnedHandle> {
    let mut handle = null_mut();
    let mut status_block = IO_STATUS_BLOCK::default();
    let status = relative_attributes(parent, name, attrs, |attributes| {
        // SAFETY: parent, name, attributes and writable output are valid until the synchronous call returns.
        unsafe { nt::NtCreateFile(&mut handle, access, attributes, &mut status_block, null(), win::FILE_ATTRIBUTE_NORMAL, SHARE, disposition, OPEN_OPTIONS | options, null(), 0) }
    })?;
    nt_result(status)?;
    // SAFETY: successful NT opens return an owned handle.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn open_for_delete(parent: &OwnedHandle, name: &OsStr, access: u32) -> io::Result<OwnedHandle> {
    let mut handle = null_mut();
    let mut status_block = IO_STATUS_BLOCK::default();
    let status = relative_attributes(parent, name, OBJ_CASE_INSENSITIVE, |attributes| {
        let options = nt::FILE_OPEN_REPARSE_POINT | nt::FILE_OPEN_FOR_BACKUP_INTENT
            | if access & win::SYNCHRONIZE != 0 { nt::FILE_SYNCHRONOUS_IO_NONALERT } else { 0 };
        // SAFETY: all inputs and output buffers are valid through the NT open.
        unsafe { nt::NtOpenFile(&mut handle, access, attributes, &mut status_block, SHARE, options) }
    })?;
    nt_result(status)?;
    // SAFETY: successful NT opens return an owned handle.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn information(handle: HANDLE) -> io::Result<win::BY_HANDLE_FILE_INFORMATION> {
    let mut info = win::BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the caller borrows a live handle and the struct is writable.
    win_result(unsafe { win::GetFileInformationByHandle(handle, &mut info) })?;
    Ok(info)
}

fn entry_kind(attributes: u32) -> Kind {
    if attributes & win::FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        Kind::Symlink
    } else if attributes & win::FILE_ATTRIBUTE_DIRECTORY != 0 {
        Kind::Directory
    } else {
        Kind::File
    }
}

fn metadata(handle: HANDLE) -> io::Result<Metadata> {
    let info = information(handle)?;
    let combine = |high: u32, low: u32| u64::from(high) << 32 | u64::from(low);
    // SAFETY: caller has a live filesystem handle.
    let kind = if unsafe { win::GetFileType(handle) } == win::FILE_TYPE_DISK {
        entry_kind(info.dwFileAttributes)
    } else {
        Kind::Other
    };
    Ok(Metadata {
        identity: Identity { volume: info.dwVolumeSerialNumber.into(), index: combine(info.nFileIndexHigh, info.nFileIndexLow) },
        kind,
        links: info.nNumberOfLinks.into(),
        size: combine(info.nFileSizeHigh, info.nFileSizeLow),
        modified: (info.ftLastWriteTime.dwHighDateTime.into(), info.ftLastWriteTime.dwLowDateTime.into()),
    })
}

impl Directory {
    pub fn absolute(path: &Path) -> io::Result<Self> {
        Self::from_handle(open_absolute(path, win::FILE_GENERIC_READ, win::FILE_SHARE_READ | win::FILE_SHARE_WRITE, false)?)
    }

    fn from_handle(handle: OwnedHandle) -> io::Result<Self> {
        if metadata(handle.as_raw_handle())?.kind != Kind::Directory {
            return Err(unsafe_entry());
        }
        Ok(Self(handle))
    }

    pub fn child(&self, name: &OsStr) -> io::Result<Self> {
        Self::from_handle(create_relative(&self.0, name, win::FILE_GENERIC_READ, nt::FILE_DIRECTORY_FILE, nt::FILE_OPEN, RELATIVE_ATTRIBUTES)?)
    }

    pub fn metadata(&self) -> io::Result<Metadata> {
        metadata(self.0.as_raw_handle())
    }

    pub fn stat(&self, name: &OsStr) -> io::Result<Metadata> {
        let handle = create_relative(&self.0, name, STAT_ACCESS, 0, nt::FILE_OPEN, RELATIVE_ATTRIBUTES)?;
        metadata(handle.as_raw_handle())
    }

    pub fn file(&self, name: &OsStr, access: Access) -> io::Result<File> {
        let (rights, disposition) = match access {
            Access::Read => (win::FILE_GENERIC_READ, nt::FILE_OPEN),
            Access::Append => (win::FILE_GENERIC_READ | win::FILE_GENERIC_WRITE & !win::FILE_WRITE_DATA, nt::FILE_OPEN),
            Access::Create => (win::FILE_GENERIC_WRITE | STAT_ACCESS, nt::FILE_CREATE),
        };
        let handle = create_relative(&self.0, name, rights, nt::FILE_NON_DIRECTORY_FILE, disposition, RELATIVE_ATTRIBUTES)?;
        if metadata(handle.as_raw_handle())?.kind != Kind::File {
            return Err(unsafe_entry());
        }
        Ok(handle.into())
    }

    pub fn entries(&self) -> io::Result<Vec<Entry>> {
        let handle = self.child(dot())?;
        let mut class = win::FileIdBothDirectoryRestartInfo;
        let mut buffer = [0_u64; 8192];
        let mut entries = Vec::new();
        loop {
            buffer.fill(0);
            // SAFETY: the directory handle is live, and the buffer is sized and aligned for the ABI.
            let ok = unsafe { win::GetFileInformationByHandleEx(handle.0.as_raw_handle(), class, buffer.as_mut_ptr().cast(), size_of_val(&buffer) as u32) };
            if ok == 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
                    return Ok(entries);
                }
                return Err(err);
            }
            class = win::FileIdBothDirectoryInfo;
            read_entries(&buffer, &mut entries)?;
        }
    }

    pub fn rename(&self, source: &OsStr, destination: &OsStr) -> io::Result<()> {
        let source = open_for_delete(&self.0, source, win::DELETE | win::SYNCHRONIZE)?;
        // Both information classes have the same x64 layout. The legacy Boolean
        // occupies the low byte of the Flags field and the padding stays zero.
        #[repr(C)]
        struct Rename {
            flags: u32,
            directory: HANDLE,
            name_len: u32,
            name: [u16; 260],
        }
        let name: Vec<_> = destination.encode_wide().collect();
        if name.len() >= 260 {
            return Err(unsafe_entry());
        }
        let mut rename = Rename {
            flags: nt::FILE_RENAME_REPLACE_IF_EXISTS | nt::FILE_RENAME_POSIX_SEMANTICS,
            directory: self.0.as_raw_handle(),
            name_len: (name.len() * 2) as u32,
            name: [0; 260],
        };
        rename.name[..name.len()].copy_from_slice(&name);
        let status = set_information(&source, nt::FileRenameInformationEx, &rename);
        if status == 0 {
            return Ok(());
        }
        rename.flags = 1;
        nt_result(set_information(&source, nt::FileRenameInformation, &rename))
    }

    pub fn remove(&self, name: &OsStr, _: Kind) -> io::Result<()> {
        let handle = match open_for_delete(&self.0, name, win::FILE_READ_ATTRIBUTES | win::DELETE) {
            Err(err) if err.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => open_for_delete(&self.0, name, win::DELETE)?,
            result => result?,
        };
        let disposition = nt::FILE_DISPOSITION_INFORMATION_EX {
            Flags: nt::FILE_DISPOSITION_DELETE | nt::FILE_DISPOSITION_FORCE_IMAGE_SECTION_CHECK
                | nt::FILE_DISPOSITION_POSIX_SEMANTICS | nt::FILE_DISPOSITION_IGNORE_READONLY_ATTRIBUTE,
        };
        match set_information(&handle, nt::FileDispositionInformationEx, &disposition) {
            STATUS_INVALID_INFO_CLASS | STATUS_INVALID_PARAMETER | STATUS_NOT_SUPPORTED => legacy_delete(&handle),
            status => nt_result(status),
        }
    }

    pub fn sync(&self) -> io::Result<()> {
        let original = self.child(dot())?;
        let writable = create_relative(&original.0, dot(), win::FILE_WRITE_DATA | win::FILE_READ_ATTRIBUTES | win::SYNCHRONIZE, nt::FILE_DIRECTORY_FILE, nt::FILE_OPEN, 0)?;
        let sync = (|| {
            if !original.metadata()?.same_file(metadata(writable.as_raw_handle())?) {
                return Err(unsafe_entry());
            }
            flush(writable.as_raw_handle())
        })();
        let closed = close(writable);
        let original_close = original.close();
        sync.and(closed).and(original_close)
    }

    pub fn close(self) -> io::Result<()> {
        close(self.0)
    }

    pub fn verify_volume(&self) -> io::Result<()> {
        require_local_ntfs(|| self.is_remote(), || self.filesystem())
    }

    pub(crate) fn is_remote(&self) -> io::Result<bool> {
        is_remote(&self.0)
    }

    pub(crate) fn filesystem(&self) -> io::Result<String> {
        filesystem(&self.0)
    }
}

pub(crate) fn require_local_ntfs(
    remote: impl FnOnce() -> io::Result<bool>,
    filesystem: impl FnOnce() -> io::Result<String>,
) -> io::Result<()> {
    if remote()? || filesystem()? != "NTFS" {
        return Err(unsafe_entry());
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn directory_flush_diagnostics(path: &Path) {
    let opened = open_absolute(path, win::FILE_GENERIC_READ | win::FILE_GENERIC_WRITE, SHARE, false);
    println!("DIAGNOSTIC ONLY: pathname directory CreateFileW={opened:?}");
    if let Ok(handle) = opened {
        let result = flush(handle.as_raw_handle());
        let mut status = IO_STATUS_BLOCK::default();
        // SAFETY: this test holds the fixture handle and writable status block.
        let raw = unsafe { nt::NtFlushBuffersFileEx(handle.as_raw_handle(), 0, null_mut(), 0, &mut status) };
        println!("DIAGNOSTIC ONLY: FlushFileBuffers={result:?}, NtFlushBuffersFileEx(0)={raw:#x}");
    }
}

fn read_entries(buffer: &[u64], entries: &mut Vec<Entry>) -> io::Result<()> {
    type Record = win::FILE_ID_BOTH_DIR_INFO;
    const NAME: usize = offset_of!(Record, FileName);
    const INDEX: usize = offset_of!(Record, NextEntryOffset);
    const NAME_LENGTH: usize = offset_of!(Record, FileNameLength);
    const ATTRIBUTES: usize = offset_of!(Record, FileAttributes);
    // SAFETY: bytes are a read-only view of the initialized aligned buffer.
    let bytes = unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), size_of_val(buffer)) };
    let mut remaining = bytes;
    loop {
        if remaining.len() < NAME {
            return Err(unsafe_entry());
        }
        let field = |offset| u32::from_le_bytes(remaining[offset..offset + 4].try_into().expect("directory field size"));
        let next = field(INDEX) as usize;
        let length = field(NAME_LENGTH) as usize;
        let attributes = field(ATTRIBUTES);
        let record_end = if next == 0 { remaining.len() } else { next };
        if length == 0 || length % 2 != 0 || record_end > remaining.len() || NAME + length > record_end {
            return Err(unsafe_entry());
        }
        let wide: Vec<_> = remaining[NAME..NAME + length].chunks_exact(2).map(|bytes| u16::from_le_bytes([bytes[0], bytes[1]])).collect();
        let name = OsString::from_wide(&wide);
        if name != "." && name != ".." {
            entries.push(Entry { name, kind: entry_kind(attributes) });
        }
        if next == 0 {
            return Ok(());
        }
        remaining = &remaining[next..];
    }
}

fn set_information<T>(handle: &OwnedHandle, class: nt::FILE_INFORMATION_CLASS, value: &T) -> NTSTATUS {
    let mut status_block = IO_STATUS_BLOCK::default();
    // SAFETY: class-specific initialized inputs and writable IO status remain live during the call.
    unsafe { nt::NtSetInformationFile(handle.as_raw_handle(), &mut status_block, std::ptr::from_ref(value).cast(), size_of::<T>() as u32, class) }
}

fn set_win_information<T>(handle: &OwnedHandle, class: win::FILE_INFO_BY_HANDLE_CLASS, value: &T) -> io::Result<()> {
    // SAFETY: class-specific initialized input remains live during the call.
    win_result(unsafe { win::SetFileInformationByHandle(handle.as_raw_handle(), class, std::ptr::from_ref(value).cast(), size_of::<T>() as u32) })
}

fn legacy_delete(handle: &OwnedHandle) -> io::Result<()> {
    if let Ok(info) = information(handle.as_raw_handle()) {
        if info.dwFileAttributes & win::FILE_ATTRIBUTE_READONLY != 0 {
            // SAFETY: opens the same object, without resolving a caller-supplied pathname.
            let raw = unsafe { win::ReOpenFile(handle.as_raw_handle(), win::FILE_WRITE_ATTRIBUTES, SHARE, win::FILE_FLAG_OPEN_REPARSE_POINT | win::FILE_FLAG_BACKUP_SEMANTICS) };
            if raw == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: successful ReOpenFile transfers ownership.
            let writable = unsafe { OwnedHandle::from_raw_handle(raw) };
            let basic = win::FILE_BASIC_INFO { FileAttributes: info.dwFileAttributes & !win::FILE_ATTRIBUTE_READONLY, ..Default::default() };
            set_win_information(&writable, win::FileBasicInfo, &basic)?;
        }
    }
    set_win_information(handle, win::FileDispositionInfo, &win::FILE_DISPOSITION_INFO { DeleteFile: true })
}

fn is_remote(handle: &OwnedHandle) -> io::Result<bool> {
    const NETWORK_FILE_SYSTEM: u32 = 0x14;
    const REMOTE_DEVICE: u32 = 0x10;
    // FILE_FS_DEVICE_INFORMATION consists of DEVICE_TYPE then Characteristics.
    let mut device = [0_u32; 2];
    let mut status_block = IO_STATUS_BLOCK::default();
    // SAFETY: the fixed-size buffer matches FileFsDeviceInformation and the handle is live.
    let status = unsafe { nt::NtQueryVolumeInformationFile(handle.as_raw_handle(), &mut status_block, device.as_mut_ptr().cast::<c_void>(), size_of_val(&device) as u32, nt::FileFsDeviceInformation) };
    nt_result(status)?;
    Ok(device[0] == NETWORK_FILE_SYSTEM || device[1] & REMOTE_DEVICE != 0)
}

fn filesystem(handle: &OwnedHandle) -> io::Result<String> {
    let mut name = [0_u16; 261];
    // SAFETY: only the FS name output is requested, with its correctly sized writable buffer.
    win_result(unsafe { win::GetVolumeInformationByHandleW(handle.as_raw_handle(), null_mut(), 0, null_mut(), null_mut(), null_mut(), name.as_mut_ptr(), name.len() as u32) })?;
    let end = name.iter().position(|&unit| unit == 0).ok_or_else(unsafe_entry)?;
    String::from_utf16(&name[..end]).map_err(|_| unsafe_entry())
}

pub(crate) fn absolute_stat(path: &Path, follow: bool) -> io::Result<Metadata> {
    let handle = open_absolute(path, win::FILE_READ_ATTRIBUTES, SHARE, follow)?;
    metadata(handle.as_raw_handle())
}

fn final_name(handle: &OwnedHandle) -> Result<PathBuf, Failure> {
    // SAFETY: the handle is live and the first call only determines the needed UTF-16 length.
    let needed = unsafe { win::GetFinalPathNameByHandleW(handle.as_raw_handle(), null_mut(), 0, 0) };
    if needed == 0 || needed > 32768 {
        return Err(Failure::resolution("GetFinalPathNameByHandleW failed"));
    }
    let mut name = vec![0; needed as usize];
    // SAFETY: the output buffer has the exact requested capacity in UTF-16 units.
    let written = unsafe { win::GetFinalPathNameByHandleW(handle.as_raw_handle(), name.as_mut_ptr(), needed, 0) };
    if written == 0 || written >= needed {
        return Err(Failure::resolution("GetFinalPathNameByHandleW failed or directory name changed"));
    }
    normalize_final_name(&String::from_utf16_lossy(&name[..written as usize]))
}

pub(crate) fn normalize_final_name(name: &str) -> Result<PathBuf, Failure> {
    let normalized = if let Some(unc) = name.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(dos) = name.strip_prefix(r"\\?\") {
        dos.to_owned()
    } else {
        return Err(Failure::resolution("GetFinalPathNameByHandleW returned a non-DOS path"));
    };
    let path = PathBuf::from(normalized);
    if !path.is_absolute() {
        return Err(Failure::resolution("GetFinalPathNameByHandleW returned a non-absolute path"));
    }
    Ok(path)
}

pub(crate) fn final_paths(home: &Path, ancestor: &Path, expected: &Directory) -> Result<(PathBuf, PathBuf), Failure> {
    let home_by_name = absolute_stat(home, true).map_err(|_| Failure::ancestor())?;
    let pinned = expected.metadata().map_err(|_| Failure::ancestor())?;
    if !home_by_name.same_file(pinned) {
        return Err(Failure::ancestor());
    }
    let follow_ancestor = open_absolute(ancestor, win::FILE_GENERIC_READ, SHARE, true).map_err(|_| Failure::ancestor())?;
    Ok((final_name(&expected.0)?, final_name(&follow_ancestor)?))
}

pub(crate) fn canonical_barrier_root(path: &Path) -> io::Result<PathBuf> {
    let handle = open_absolute(path, win::FILE_READ_ATTRIBUTES, SHARE, true)?;
    final_name(&handle).map_err(|_| unsafe_entry())
}

pub(crate) fn file_metadata(file: &File) -> io::Result<Metadata> {
    metadata(file.as_raw_handle())
}

pub(crate) fn file_link_count(file: &File, _: Metadata) -> io::Result<u64> {
    Ok(information(file.as_raw_handle())?.nNumberOfLinks.into())
}

pub(crate) fn sync_file(file: &File) -> io::Result<()> {
    flush(file.as_raw_handle())
}

fn flush(handle: HANDLE) -> io::Result<()> {
    // SAFETY: the handle belongs to the caller and remains valid for the flush.
    win_result(unsafe { win::FlushFileBuffers(handle) })
}

pub(crate) fn close_file(file: File) -> io::Result<()> {
    close(file.into())
}

fn close(handle: OwnedHandle) -> io::Result<()> {
    // SAFETY: ownership is transferred to CloseHandle exactly once.
    win_result(unsafe { CloseHandle(handle.into_raw_handle()) })
}

pub(crate) fn exact_name(name: &OsStr) -> &[u8] {
    name.as_encoded_bytes()
}
