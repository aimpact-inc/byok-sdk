use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::os::fd::{IntoRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags, Stat};
use rustix::io::Errno;

use super::{Access, Entry, Identity, Kind, Metadata, dot, unsafe_entry};

pub(crate) struct Directory(OwnedFd);

fn kind(file_type: FileType) -> Kind {
    match file_type {
        FileType::Directory => Kind::Directory,
        FileType::RegularFile => Kind::File,
        FileType::Symlink => Kind::Symlink,
        _ => Kind::Other,
    }
}

pub(crate) fn metadata_from_stat(stat: Stat) -> Metadata {
    Metadata {
        identity: Identity { volume: stat.st_dev as u64, index: stat.st_ino },
        kind: kind(FileType::from_raw_mode(stat.st_mode)),
        links: stat.st_nlink.into(),
        size: u64::try_from(stat.st_size).unwrap_or(u64::MAX),
        modified: (stat.st_mtime, stat.st_mtime_nsec),
    }
}

impl Directory {
    pub fn absolute(path: &Path) -> io::Result<Self> {
        Ok(Self(fs::open(path, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty())?))
    }

    pub fn child(&self, name: &OsStr) -> io::Result<Self> {
        Ok(Self(fs::openat(&self.0, name, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty())?))
    }

    pub fn metadata(&self) -> io::Result<Metadata> {
        Ok(metadata_from_stat(fs::fstat(&self.0)?))
    }

    pub fn stat(&self, name: &OsStr) -> io::Result<Metadata> {
        Ok(metadata_from_stat(fs::statat(&self.0, name, AtFlags::SYMLINK_NOFOLLOW)?))
    }

    pub fn file(&self, name: &OsStr, access: Access) -> io::Result<File> {
        let flags = match access {
            Access::Read => OFlags::RDONLY | OFlags::NONBLOCK,
            Access::Append => OFlags::RDWR | OFlags::APPEND | OFlags::NONBLOCK,
            Access::Create => OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL,
        };
        Ok(fs::openat(&self.0, name, flags | OFlags::CLOEXEC | OFlags::NOFOLLOW, Mode::RUSR | Mode::WUSR)?.into())
    }

    pub fn entries(&self) -> io::Result<Vec<Entry>> {
        let mut entries = Vec::new();
        for entry in Dir::read_from(&self.0)? {
            let entry = entry?;
            let name = OsStr::from_bytes(entry.file_name().to_bytes());
            if name == "." || name == ".." {
                continue;
            }
            let kind = if entry.file_type() == FileType::Unknown {
                self.stat(name)?.kind
            } else {
                kind(entry.file_type())
            };
            entries.push(Entry { name: name.to_owned(), kind });
        }
        Ok(entries)
    }

    pub fn rename(&self, source: &OsStr, destination: &OsStr) -> io::Result<()> {
        Ok(fs::renameat(&self.0, source, &self.0, destination)?)
    }

    pub fn remove(&self, name: &OsStr, kind: Kind) -> io::Result<()> {
        let flags = if kind == Kind::Directory { AtFlags::REMOVEDIR } else { AtFlags::empty() };
        Ok(fs::unlinkat(&self.0, name, flags)?)
    }

    pub fn sync(&self) -> io::Result<()> {
        let operation = self.child(dot())?;
        let synced = full_sync(&operation.0);
        let closed = operation.close();
        synced.and(closed)
    }

    pub fn close(self) -> io::Result<()> {
        close(self.0)
    }

    pub fn verify_volume(&self) -> io::Result<()> {
        const MNT_LOCAL: u32 = 0x1000;
        let info = fs::fstatfs(&self.0)?;
        if info.f_flags & MNT_LOCAL == 0 {
            return Err(unsafe_entry());
        }
        Ok(())
    }
}

pub(crate) fn absolute_stat(path: &Path, follow: bool) -> io::Result<Metadata> {
    Ok(metadata_from_stat(if follow { fs::stat(path)? } else { fs::lstat(path)? }))
}

pub(crate) fn final_paths(home: &Path, ancestor: &Path, _: &Directory) -> Result<(PathBuf, PathBuf), super::super::protocol::Failure> {
    use super::super::protocol::Failure;
    let canonical = |path| std::fs::canonicalize(path).map_err(|_| Failure::ancestor());
    Ok((canonical(home)?, canonical(ancestor)?))
}

pub(crate) fn canonical_barrier_root(path: &Path) -> io::Result<PathBuf> {
    std::fs::canonicalize(path)
}

pub(crate) fn file_metadata(file: &File) -> io::Result<Metadata> {
    Ok(metadata_from_stat(fs::fstat(file)?))
}

pub(crate) fn file_link_count(_: &File, metadata: Metadata) -> io::Result<u64> {
    Ok(metadata.links)
}

pub(crate) fn sync_file(file: &File) -> io::Result<()> {
    full_sync(file)
}

pub(crate) fn close_file(file: File) -> io::Result<()> {
    close(file.into())
}

fn close(fd: OwnedFd) -> io::Result<()> {
    // SAFETY: ownership moves out of the descriptor and close consumes it on every result.
    Ok(unsafe { rustix::io::try_close(fd.into_raw_fd()) }?)
}

fn full_sync(fd: &impl std::os::fd::AsFd) -> io::Result<()> {
    full_sync_with(|| fs::fcntl_fullfsync(fd))
}

pub(crate) fn full_sync_with(mut sync: impl FnMut() -> rustix::io::Result<()>) -> io::Result<()> {
    loop {
        match sync() {
            Err(Errno::INTR) => continue,
            result => return Ok(result?),
        }
    }
}

pub(crate) fn exact_name(name: &OsStr) -> &[u8] {
    name.as_bytes()
}
