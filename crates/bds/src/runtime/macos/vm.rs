//! A Linux guest driven directly through Virtualization.framework.
//!
//! Every framework call happens on the machine's private serial dispatch
//! queue, so the host process (CLI or desktop app) needs no main run loop.

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchQueueAttr, DispatchRetained};
use objc2::rc::Retained;
use objc2::AnyThread;
use objc2_foundation::{NSArray, NSError, NSString, NSURL};
use objc2_virtualization::{
    VZBootLoader, VZDirectoryShare, VZDirectorySharingDeviceConfiguration,
    VZDiskImageStorageDeviceAttachment, VZEFIBootLoader, VZEFIVariableStore,
    VZEFIVariableStoreInitializationOptions, VZEntropyDeviceConfiguration,
    VZFileSerialPortAttachment, VZLinuxRosettaAvailability, VZLinuxRosettaDirectoryShare,
    VZNATNetworkDeviceAttachment, VZNetworkDeviceAttachment, VZNetworkDeviceConfiguration,
    VZSerialPortAttachment, VZSerialPortConfiguration, VZSharedDirectory, VZSingleDirectoryShare,
    VZStorageDeviceConfiguration, VZVirtioBlockDeviceConfiguration,
    VZVirtioConsoleDeviceSerialPortConfiguration, VZVirtioEntropyDeviceConfiguration,
    VZVirtioFileSystemDeviceConfiguration, VZVirtioNetworkDeviceConfiguration, VZVirtualMachine,
    VZVirtualMachineConfiguration, VZVirtualMachineState,
};

use crate::{BdsError, Result};

pub(super) const SHARE_TAG: &str = "salp-share";

pub(super) struct MachineSpec {
    pub disk: PathBuf,
    pub efi_variables: PathBuf,
    /// Read-only cloud-init seed attached as a second disk.
    pub seed: Option<PathBuf>,
    pub share: PathBuf,
    pub console_log: PathBuf,
    pub memory_gib: u32,
    pub cpus: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum MachineState {
    Running,
    Transitioning,
    Stopped,
    Failed,
}

/// Framework objects confined to the machine queue.
struct QueueBound<T>(T);
// SAFETY: values are only dereferenced inside closures run on the machine's
// serial queue; moving them between threads does not touch them.
unsafe impl<T> Send for QueueBound<T> {}

impl<T> QueueBound<T> {
    /// Taking `self` makes closures capture the whole wrapper, not its field.
    fn into_inner(self) -> T {
        self.0
    }
}

pub(super) struct GuestMachine {
    queue: DispatchRetained<DispatchQueue>,
    machine: QueueBound<Retained<VZVirtualMachine>>,
}

fn url(path: &Path) -> Retained<NSURL> {
    NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()))
}

fn describe(error: &NSError) -> String {
    let message = error.localizedDescription().to_string();
    if message.contains("com.apple.security.virtualization") || message.contains("entitlement") {
        return format!("{message}\n{}", entitlement_hint());
    }
    message
}

const ENTITLEMENTS: &str = include_str!("../../../virtualization.entitlements");

/// A copy-pasteable fix: an absolute entitlements file, and the enclosing
/// `.app` bundle when this process runs from one (signing only the inner
/// executable leaves the bundle seal broken).
fn entitlement_hint() -> String {
    let executable = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("salp"));
    let entitlements = std::env::temp_dir().join("salp-virtualization.entitlements");
    let _ = std::fs::write(&entitlements, ENTITLEMENTS);
    let bundle = executable
        .ancestors()
        .find(|path| path.extension().is_some_and(|extension| extension == "app"))
        .map(Path::to_path_buf);
    let (target, deep, restart) = match &bundle {
        Some(bundle) => (
            bundle.clone(),
            " --deep",
            " Quit and reopen the app afterwards.",
        ),
        None => (executable, "", ""),
    };
    format!(
        "This build is not signed for Virtualization.framework, which runs the Linux guest for the server. Sign it once with:\n  codesign --force{deep} --sign - --entitlements \"{}\" \"{}\"\n{restart}",
        entitlements.display(),
        target.display()
    )
    .trim_end()
    .to_owned()
}

#[cfg(test)]
#[test]
fn entitlement_hint_uses_absolute_paths() {
    let hint = entitlement_hint();
    let entitlements = std::env::temp_dir().join("salp-virtualization.entitlements");
    assert!(hint.contains(&entitlements.display().to_string()));
    assert!(std::fs::read_to_string(entitlements)
        .unwrap()
        .contains("com.apple.security.virtualization"));
}

/// Create an empty EFI variable store for a fresh guest.
pub(super) fn create_efi_variables(path: &Path) -> Result<()> {
    let _ = std::fs::remove_file(path);
    unsafe {
        VZEFIVariableStore::initCreatingVariableStoreAtURL_options_error(
            VZEFIVariableStore::alloc(),
            &url(path),
            VZEFIVariableStoreInitializationOptions::AllowOverwrite,
        )
    }
    .map(|_| ())
    .map_err(|error| {
        BdsError::Runtime(format!(
            "Could not create EFI variables: {}",
            describe(&error)
        ))
    })
}

fn configuration(spec: &MachineSpec) -> Result<Retained<VZVirtualMachineConfiguration>> {
    let fail = |what: &str, error: Retained<NSError>| {
        BdsError::Runtime(format!("{what}: {}", describe(&error)))
    };
    unsafe {
        let config = VZVirtualMachineConfiguration::new();
        config.setCPUCount(spec.cpus as usize);
        config.setMemorySize(u64::from(spec.memory_gib) * 1024 * 1024 * 1024);

        let boot = VZEFIBootLoader::new();
        let variables =
            VZEFIVariableStore::initWithURL(VZEFIVariableStore::alloc(), &url(&spec.efi_variables));
        boot.setVariableStore(Some(&variables));
        let boot: &VZBootLoader = &boot;
        config.setBootLoader(Some(boot));

        let mut storage: Vec<Retained<VZStorageDeviceConfiguration>> = Vec::new();
        let disk = VZDiskImageStorageDeviceAttachment::initWithURL_readOnly_error(
            VZDiskImageStorageDeviceAttachment::alloc(),
            &url(&spec.disk),
            false,
        )
        .map_err(|error| fail("Could not attach the guest disk", error))?;
        storage.push(Retained::into_super(
            VZVirtioBlockDeviceConfiguration::initWithAttachment(
                VZVirtioBlockDeviceConfiguration::alloc(),
                &disk,
            ),
        ));
        if let Some(seed) = &spec.seed {
            let seed = VZDiskImageStorageDeviceAttachment::initWithURL_readOnly_error(
                VZDiskImageStorageDeviceAttachment::alloc(),
                &url(seed),
                true,
            )
            .map_err(|error| fail("Could not attach the cloud-init seed", error))?;
            storage.push(Retained::into_super(
                VZVirtioBlockDeviceConfiguration::initWithAttachment(
                    VZVirtioBlockDeviceConfiguration::alloc(),
                    &seed,
                ),
            ));
        }
        config.setStorageDevices(&NSArray::from_retained_slice(&storage));

        let mut shares: Vec<Retained<VZDirectorySharingDeviceConfiguration>> = Vec::new();
        let directory = VZSharedDirectory::initWithURL_readOnly(
            VZSharedDirectory::alloc(),
            &url(&spec.share),
            false,
        );
        let single =
            VZSingleDirectoryShare::initWithDirectory(VZSingleDirectoryShare::alloc(), &directory);
        let device = VZVirtioFileSystemDeviceConfiguration::initWithTag(
            VZVirtioFileSystemDeviceConfiguration::alloc(),
            &NSString::from_str(SHARE_TAG),
        );
        let single: &VZDirectoryShare = &single;
        device.setShare(Some(single));
        shares.push(Retained::into_super(device));
        if cfg!(target_arch = "aarch64") {
            match VZLinuxRosettaDirectoryShare::availability() {
                VZLinuxRosettaAvailability::Installed => {}
                VZLinuxRosettaAvailability::NotInstalled => {
                    return Err(BdsError::Runtime(
                        "Rosetta is needed to run the x86-64 server on Apple silicon. Install it with: softwareupdate --install-rosetta --agree-to-license".into(),
                    ))
                }
                _ => return Err(BdsError::Unsupported("Rosetta for Linux is not supported on this Mac".into())),
            }
            let rosetta =
                VZLinuxRosettaDirectoryShare::initWithError(VZLinuxRosettaDirectoryShare::alloc())
                    .map_err(|error| fail("Could not share Rosetta with the guest", error))?;
            let device = VZVirtioFileSystemDeviceConfiguration::initWithTag(
                VZVirtioFileSystemDeviceConfiguration::alloc(),
                &NSString::from_str("rosetta"),
            );
            let rosetta: &VZDirectoryShare = &rosetta;
            device.setShare(Some(rosetta));
            shares.push(Retained::into_super(device));
        }
        config.setDirectorySharingDevices(&NSArray::from_retained_slice(&shares));

        let network = VZVirtioNetworkDeviceConfiguration::new();
        let nat = VZNATNetworkDeviceAttachment::new();
        let nat: &VZNetworkDeviceAttachment = &nat;
        network.setAttachment(Some(nat));
        let network: Retained<VZNetworkDeviceConfiguration> = Retained::into_super(network);
        config.setNetworkDevices(&NSArray::from_retained_slice(&[network]));

        let entropy: Retained<VZEntropyDeviceConfiguration> =
            Retained::into_super(VZVirtioEntropyDeviceConfiguration::new());
        config.setEntropyDevices(&NSArray::from_retained_slice(&[entropy]));

        if !spec.console_log.exists() {
            let _ = std::fs::write(&spec.console_log, b"");
        }
        let console = VZFileSerialPortAttachment::initWithURL_append_error(
            VZFileSerialPortAttachment::alloc(),
            &url(&spec.console_log),
            true,
        )
        .map_err(|error| fail("Could not open the guest console log", error))?;
        let serial = VZVirtioConsoleDeviceSerialPortConfiguration::new();
        let console: &VZSerialPortAttachment = &console;
        serial.setAttachment(Some(console));
        let serial: Retained<VZSerialPortConfiguration> = Retained::into_super(serial);
        config.setSerialPorts(&NSArray::from_retained_slice(&[serial]));

        config
            .validateWithError()
            .map_err(|error| fail("The guest configuration is invalid", error))?;
        Ok(config)
    }
}

impl GuestMachine {
    pub(super) fn start(spec: &MachineSpec) -> Result<Self> {
        if !unsafe { VZVirtualMachine::isSupported() } {
            return Err(BdsError::Unsupported(
                "This Mac does not support virtualization".into(),
            ));
        }
        let config = QueueBound(configuration(spec)?);
        let queue = DispatchQueue::new("dev.salp.bds.machine", DispatchQueueAttr::SERIAL);
        let mut created = None;
        {
            let created = QueueBound(&mut created);
            let queue_ref = QueueBound(&*queue);
            queue.exec_sync(move || {
                // Destructure whole wrappers; 2021 closures would otherwise capture fields.
                let (QueueBound(created), QueueBound(config), QueueBound(queue)) =
                    (created, config, queue_ref);
                let machine = unsafe {
                    VZVirtualMachine::initWithConfiguration_queue(
                        VZVirtualMachine::alloc(),
                        &config,
                        queue,
                    )
                };
                *created = Some(QueueBound(machine));
            });
        }
        let machine = created.expect("machine created on its queue");
        let guest = Self { queue, machine };
        let (sender, receiver) = mpsc::channel::<Option<String>>();
        let machine = QueueBound(guest.machine.0.clone());
        guest.queue.exec_async(move || {
            let machine = machine.into_inner();
            let handler = RcBlock::new(move |error: *mut NSError| {
                let _ = sender.send(unsafe { error.as_ref() }.map(describe));
            });
            unsafe { machine.startWithCompletionHandler(&handler) };
        });
        match receiver.recv_timeout(Duration::from_secs(60)) {
            Ok(None) => Ok(guest),
            Ok(Some(message)) => Err(BdsError::Runtime(format!(
                "The guest did not start: {message}"
            ))),
            Err(_) => Err(BdsError::Runtime(
                "The guest did not start within a minute".into(),
            )),
        }
    }

    pub(super) fn state(&self) -> MachineState {
        let machine = QueueBound(self.machine.0.clone());
        let mut state = VZVirtualMachineState::Error;
        let out = QueueBound(&mut state);
        self.queue.exec_sync(move || {
            let (QueueBound(out), QueueBound(machine)) = (out, machine);
            *out = unsafe { machine.state() };
        });
        match state {
            VZVirtualMachineState::Running => MachineState::Running,
            VZVirtualMachineState::Stopped => MachineState::Stopped,
            VZVirtualMachineState::Error => MachineState::Failed,
            _ => MachineState::Transitioning,
        }
    }

    /// Ask the guest OS to shut down (ACPI power button).
    pub(super) fn request_stop(&self) {
        let machine = QueueBound(self.machine.0.clone());
        self.queue.exec_sync(move || {
            let machine = machine.into_inner();
            unsafe {
                if machine.canRequestStop() {
                    let _ = machine.requestStopWithError();
                }
            }
        });
    }

    /// Stop the machine immediately, like pulling the power cord.
    pub(super) fn force_stop(&self) {
        let machine = QueueBound(self.machine.0.clone());
        let (sender, receiver) = mpsc::channel::<()>();
        self.queue.exec_async(move || {
            let machine = machine.into_inner();
            unsafe {
                if machine.canStop() {
                    let handler = RcBlock::new(move |_error: *mut NSError| {
                        let _ = sender.send(());
                    });
                    machine.stopWithCompletionHandler(&handler);
                } else {
                    let _ = sender.send(());
                }
            }
        });
        let _ = receiver.recv_timeout(Duration::from_secs(20));
    }

    pub(super) fn wait_stopped(&self, timeout: Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if matches!(self.state(), MachineState::Stopped | MachineState::Failed) {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
}

impl Drop for GuestMachine {
    fn drop(&mut self) {
        if !matches!(self.state(), MachineState::Stopped | MachineState::Failed) {
            self.force_stop();
        }
    }
}
