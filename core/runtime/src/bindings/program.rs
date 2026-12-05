//! `env.PROGRAM.output`: a program run on the server, as Deno's `Deno.Command(...).output()`: in its own process
//! group, with the arguments, folder and environment given and what's given on its standard input, and what it printed
//! on each output once it's ended. It's stopped with its call.
use std::collections::BTreeMap;
use std::process::Stdio;
use tokio::io::AsyncWriteExt;

/// Its exit code (-1 where a signal ended it), and what it printed on its standard output and error.
pub async fn output(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    env: &BTreeMap<String, String>,
    stdin: Option<bytes::Bytes>,
) -> Result<(i32, Vec<u8>, Vec<u8>), String> {
    let mut cmd = tokio::process::Command::new(command);
    cmd.args(args).envs(env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    let mut child = cmd.spawn().map_err(|e| format!("{command} didn't start: {e}"))?;
    let mut input = child.stdin.take().expect("piped");
    let writing = async move {
        if let Some(bytes) = stdin {
            let _ = input.write_all(&bytes).await;
        }
        drop(input);
    };
    let (_, out) = tokio::join!(writing, child.wait_with_output());
    let out = out.map_err(|e| e.to_string())?;
    Ok((out.status.code().unwrap_or(-1), out.stdout, out.stderr))
}
