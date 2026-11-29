//! The sandbox app's relay, which a program behind the wall (`Sandbox.start/3`) runs under when it needs a port: the wall
//! gives it no network, not even this machine's own, but it does give it a folder it writes, where a unix socket
//! reaches the server that started it. A program that talks over a port (Chrome's DevTools, its proxy) is started as
//!
//!     relay [--serve <socket>=<port>]... [--forward <port>=<socket>]... [--preload <library>] -- <program> [<argument>]...
//!
//! It starts the program, with its standard input, output and error, and ends with its exit code. Beside it:
//!
//! - `--serve <socket>=<port>` makes a unix socket the server connects to: each connection reaches the program's
//!   port, 127.0.0.1:<port> inside the wall, for as long as it lasts.
//! - `--forward <port>=<socket>` makes 127.0.0.1:<port> inside the wall, which the program connects to: each
//!   connection reaches the unix socket the server listens on.
//! - `--preload <library>`, on Windows, loads a library into the program before it runs (`windows.rs`).
//!
//! The wall's own loopback is its own: nothing outside reaches the program, and the program reaches nothing outside but
//! these sockets.
#[cfg(windows)]
mod windows;

use std::io;
use std::net::{Shutdown, TcpListener, TcpStream};
use std::thread;
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
#[cfg(windows)]
use uds_windows::{UnixListener, UnixStream};

/// Copies from `from` to `to` until `from` ends, then says `to` has no more.
fn copy<R: io::Read, W: io::Write>(mut from: R, mut to: W, done: impl FnOnce()) {
    let _ = io::copy(&mut from, &mut to);
    done();
}

fn join(tcp: TcpStream, unix: UnixStream) {
    let (tcp_in, unix_in) = (tcp.try_clone(), unix.try_clone());
    let (Ok(tcp_in), Ok(unix_in)) = (tcp_in, unix_in) else { return };
    let to_unix = unix.try_clone().unwrap();
    let to_tcp = tcp.try_clone().unwrap();
    thread::spawn(move || copy(tcp_in, to_unix, || { let _ = unix.shutdown(Shutdown::Write); }));
    thread::spawn(move || copy(unix_in, to_tcp, || { let _ = tcp.shutdown(Shutdown::Write); }));
}

fn serve(socket: String, port: u16) -> io::Result<()> {
    let listener = UnixListener::bind(&socket)?;
    thread::spawn(move || {
        for unix in listener.incoming().flatten() {
            if let Ok(tcp) = TcpStream::connect(("127.0.0.1", port)) {
                join(tcp, unix);
            }
        }
    });
    Ok(())
}

fn forward(port: u16, socket: String) -> io::Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", port))?;
    thread::spawn(move || {
        for tcp in listener.incoming().flatten() {
            if let Ok(unix) = UnixStream::connect(&socket) {
                join(tcp, unix);
            }
        }
    });
    Ok(())
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut preload = None;
    while let Some(flag) = args.next() {
        if flag == "--" {
            break;
        }
        let value = args.next().unwrap_or_default();
        let started_one = match flag.as_str() {
            "--serve" | "--forward" => {
                let Some((left, right)) = value.split_once('=') else {
                    eprintln!("relay: {flag} takes <socket>=<port> or <port>=<socket>, not {value:?}");
                    std::process::exit(2);
                };
                if flag == "--serve" {
                    right.parse().map_err(|_| io::Error::other("a port is a number")).and_then(|port| serve(left.to_string(), port))
                } else {
                    left.parse().map_err(|_| io::Error::other("a port is a number")).and_then(|port| forward(port, right.to_string()))
                }
            }
            "--preload" => {
                preload = Some(value.clone());
                Ok(())
            }
            _ => {
                eprintln!("relay: no flag {flag}");
                std::process::exit(2);
            }
        };
        if let Err(why) = started_one {
            eprintln!("relay: {flag} {value}: {why}");
            std::process::exit(2);
        }
    }
    let Some(program) = args.next() else {
        eprintln!("relay: no program after --");
        std::process::exit(2);
    };
    std::process::exit(run(&program, args.collect(), preload.as_deref()));
}

/// Starts the program and waits for it: its exit code.
#[cfg(unix)]
fn run(program: &str, args: Vec<String>, preload: Option<&str>) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    if preload.is_some() {
        eprintln!("relay: --preload is for Windows");
        return 2;
    }
    let mut child = match std::process::Command::new(program).args(args).spawn() {
        Ok(child) => child,
        Err(why) => {
            eprintln!("relay: couldn't start {program}: {why}");
            return 126;
        }
    };
    match child.wait() {
        Ok(status) => status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
        Err(why) => {
            eprintln!("relay: {why}");
            1
        }
    }
}

#[cfg(windows)]
fn run(program: &str, args: Vec<String>, preload: Option<&str>) -> i32 {
    windows::run(program, args, preload)
}
