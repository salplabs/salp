use salp_project::BuildOptions;

pub(super) fn options() -> BuildOptions {
    BuildOptions {
        targets: salp_project_config::TargetPlan::folder("out"),
        ..Default::default()
    }
}
