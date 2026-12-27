use miette::Result;

use super::{print_build_stats, run_build, BuildFlags};

pub async fn run(flags: BuildFlags, quiet: bool) -> Result<()> {
    let json = flags.json_command.is_some();
    let (target, stats, elapsed) = run_build(&flags).await?;
    if json {
        super::report::success(
            "build",
            super::report::build_result(&stats, &target.target_dir, elapsed),
        )?;
    } else {
        print_build_stats(&stats, &target.target_dir, elapsed, quiet);
    }
    Ok(())
}
