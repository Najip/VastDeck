//! Lets programs in WSL2 (OpenCode there) reach the model behind VastDeck's tunnel.
//!
//! The tunnel listens on Windows' 127.0.0.1 only, and WSL2 on its usual (NAT) network
//! is another machine to Windows: its 127.0.0.1 is its own. Windows is reachable from
//! WSL2 at the address of Windows' "vEthernet (WSL)" adapter, which is WSL2's default
//! gateway. So while VastDeck runs it listens on that address and passes each
//! connection on to the tunnel's port on 127.0.0.1.
//!
//! Who may connect: the listener is on the WSL adapter's address only, a connection is
//! taken only from an address in that adapter's own network (the same first 20 bits,
//! WSL2's network size), and the firewall rule VastDeck adds (VastDeck-WSL) lets only
//! private addresses reach that one port. The model's API has no password, so it is
//! never opened to the local network or the internet here.
//!
//! With WSL2's mirrored networking (Windows 11) 127.0.0.1 is shared and none of this
//! is needed: the gateway is then not an address of this PC, and nothing is started.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The gateway in the answer of `ip -4 route show default` ("default via 172.25.0.1 dev eth0 …").
pub(crate) fn gateway(out: &str) -> Option<Ipv4Addr> {
    out.lines().find_map(|l| {
        let mut w = l.split_whitespace();
        (w.next() == Some("default") && w.next() == Some("via")).then(|| w.next()).flatten().and_then(|ip| ip.parse().ok())
    })
}

/// Whether `peer` is in the WSL adapter's own network (the same first 20 bits as `host`).
pub(crate) fn same_net(host: Ipv4Addr, peer: IpAddr) -> bool {
    match peer {
        IpAddr::V4(p) => (u32::from(p) ^ u32::from(host)) >> 12 == 0,
        IpAddr::V6(_) => false,
    }
}

struct Bridge {
    ip: Ipv4Addr,
    port: u16,
    stop: Arc<AtomicBool>,
}

static BRIDGE: Mutex<Option<Bridge>> = Mutex::new(None);

fn copy(mut from: TcpStream, mut to: TcpStream) {
    let _ = io::copy(&mut from, &mut to);
    let _ = to.shutdown(Shutdown::Write);
}

/// Takes connections until `stop`, each from the adapter's network only, and passes
/// them on to `target` on 127.0.0.1.
pub(crate) fn serve(listener: TcpListener, host: Ipv4Addr, target: u16, stop: Arc<AtomicBool>) {
    let _ = listener.set_nonblocking(true);
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((s, peer)) => {
                if !same_net(host, peer.ip()) {
                    continue;
                }
                std::thread::spawn(move || {
                    let _ = s.set_nonblocking(false);
                    let Ok(t) = TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, target)), Duration::from_secs(5)) else { return };
                    let (Ok(s2), Ok(t2)) = (s.try_clone(), t.try_clone()) else { return };
                    std::thread::spawn(move || copy(s2, t));
                    copy(t2, s);
                });
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(100)),
            Err(_) => std::thread::sleep(Duration::from_millis(500)),
        }
    }
}

/// What listening on the gateway's address came to.
#[derive(Debug, PartialEq)]
pub(crate) enum Listen {
    /// It listens (or already did): programs in WSL2 use this address.
    On(Ipv4Addr),
    /// The address is not one of this PC's: WSL2 shares Windows' network (mirrored), so 127.0.0.1 works there.
    Shared,
}

/// Listens on `ip`:`port` and passes connections on to 127.0.0.1:`port`. One bridge at
/// a time: another address or port replaces the one before.
pub(crate) fn listen(ip: Ipv4Addr, port: u16) -> Result<Listen, String> {
    let mut b = BRIDGE.lock().map_err(|_| "The bridge to WSL2 is stuck.".to_string())?;
    if let Some(cur) = b.as_ref() {
        if cur.ip == ip && cur.port == port {
            return Ok(Listen::On(ip));
        }
        cur.stop.store(true, Ordering::Relaxed);
        *b = None;
        // The old listener closes at its next look (100 ms).
        std::thread::sleep(Duration::from_millis(250));
    }
    match TcpListener::bind((ip, port)) {
        Ok(l) => {
            let stop = Arc::new(AtomicBool::new(false));
            let s2 = stop.clone();
            std::thread::spawn(move || serve(l, ip, port, s2));
            *b = Some(Bridge { ip, port, stop });
            Ok(Listen::On(ip))
        }
        Err(e) if e.kind() == io::ErrorKind::AddrNotAvailable => Ok(Listen::Shared),
        Err(e) => Err(format!("VastDeck could not listen on {ip}:{port} for WSL2: {e}")),
    }
}

#[cfg(windows)]
const FW_RULE: &str = "VastDeck-WSL";

/// Windows: makes sure the firewall lets WSL2 reach `port` on this PC, with a rule of
/// VastDeck's own for that one port and private addresses only. Adding it needs
/// administrator rights, so Windows shows its permission prompt, once per port.
#[cfg(windows)]
pub(crate) fn allow(port: u16) -> Result<(), String> {
    use crate::ssh::quiet;
    use std::process::{Command, Stdio};
    let present = || {
        quiet(Command::new("netsh").args(["advfirewall", "firewall", "show", "rule", &format!("name={FW_RULE}")]))
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map(|o| o.status.success() && crate::util::has_number(&String::from_utf8_lossy(&o.stdout), port))
            .unwrap_or(false)
    };
    if present() {
        return Ok(());
    }
    let line = format!(
        "/c netsh advfirewall firewall delete rule name={FW_RULE} & netsh advfirewall firewall add rule name={FW_RULE} dir=in action=allow protocol=TCP localport={port} remoteip=172.16.0.0/12,192.168.0.0/16,10.0.0.0/8 profile=any"
    );
    let ps = format!(
        "try {{ $p = Start-Process cmd -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ErrorAction Stop -ArgumentList '{line}'; \
         if ($null -eq $p.ExitCode) {{ exit 3 }}; exit $p.ExitCode }} catch {{ exit 2 }}"
    );
    let code = quiet(Command::new("powershell").args(["-NoProfile", "-Command", &ps]))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| format!("Could not start the Windows Firewall command: {e}"))?
        .code();
    if present() || code == Some(0) {
        Ok(())
    } else {
        Err(format!(
            "Windows did not add the firewall rule that lets WSL2 reach port {port}{}.",
            if code == Some(2) { " (the permission prompt was declined)" } else { "" }
        ))
    }
}

#[cfg(not(windows))]
pub(crate) fn allow(_port: u16) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn the_gateway_is_read_from_the_route() {
        assert_eq!(gateway("default via 172.25.208.1 dev eth0 proto kernel\n"), Some(Ipv4Addr::new(172, 25, 208, 1)));
        assert_eq!(gateway("10.0.0.0/8 dev eth1\ndefault via 192.168.1.1 dev eth0"), Some(Ipv4Addr::new(192, 168, 1, 1)));
        assert_eq!(gateway("default dev tun0 scope link"), None);
        assert_eq!(gateway(""), None);
    }

    #[test]
    fn only_the_adapters_own_network_may_connect() {
        let host = Ipv4Addr::new(172, 25, 208, 1);
        assert!(same_net(host, "172.25.210.77".parse().unwrap()) && same_net(host, "172.25.223.254".parse().unwrap()));
        assert!(!same_net(host, "172.25.224.1".parse().unwrap()) && !same_net(host, "192.168.1.5".parse().unwrap()) && !same_net(host, "::1".parse().unwrap()));
    }

    #[test]
    fn connections_are_passed_on_and_others_are_dropped() {
        // A stand-in for the tunnel's port: answers what it got, in capitals.
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        let tport = target.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut s in target.incoming().flatten() {
                let mut b = [0u8; 5];
                if s.read_exact(&mut b).is_ok() {
                    let _ = s.write_all(&b.to_ascii_uppercase());
                }
            }
        });
        let ask = |host: Ipv4Addr| {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = l.local_addr().unwrap().port();
            let stop = Arc::new(AtomicBool::new(false));
            let s2 = stop.clone();
            std::thread::spawn(move || serve(l, host, tport, s2));
            let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
            c.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let _ = c.write_all(b"hello");
            let mut got = String::new();
            let _ = c.read_to_string(&mut got);
            stop.store(true, Ordering::Relaxed);
            got
        };
        // From the listener's own network it goes through; from another it is dropped.
        assert_eq!(ask(Ipv4Addr::LOCALHOST), "HELLO");
        assert_eq!(ask(Ipv4Addr::new(172, 25, 208, 1)), "");
    }

    #[test]
    fn an_address_that_is_not_this_pcs_means_a_shared_network() {
        // TEST-NET-3 is never an address of this machine.
        assert_eq!(listen(Ipv4Addr::new(203, 0, 113, 7), 47999), Ok(Listen::Shared));
    }
}
