use super::publish::validate_remote_url;
use super::{
    fetch, publish, publish_plan, pull, push, GitNewRemote, GitPublishOutcome, GitPublishPlan,
    GitPublishPlanRequest, GitPublishRequest,
};
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::{tempdir, TempDir};

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().into()
}

/// A repository on `feature` with one commit, plus a dirty tracked and an
/// untracked file. Git's push defaults are pinned so a user's global
/// `push.autoSetupRemote` cannot hide a missing upstream.
fn local_repository(directory: &TempDir) -> PathBuf {
    let root = directory.path().join("local");
    std::fs::create_dir(&root).unwrap();
    git(&root, &["init", "-q", "-b", "feature"]);
    for (key, value) in [
        ("user.email", "test@example.com"),
        ("user.name", "Salp Tests"),
        ("push.default", "simple"),
        ("push.autoSetupRemote", "false"),
    ] {
        git(&root, &["config", key, value]);
    }
    std::fs::write(root.join("file.txt"), "committed\n").unwrap();
    git(&root, &["add", "file.txt"]);
    git(&root, &["commit", "-qm", "first"]);
    std::fs::write(root.join("file.txt"), "dirty\n").unwrap();
    std::fs::write(root.join("untracked.txt"), "untracked\n").unwrap();
    root
}

fn bare_remote(directory: &TempDir, name: &str) -> PathBuf {
    let path = directory.path().join(name);
    git(
        directory.path(),
        &["init", "-q", "--bare", path.to_str().unwrap()],
    );
    path
}

fn root_path(root: &Path) -> String {
    root.to_string_lossy().into()
}

async fn plan(root: &Path, new_remote: Option<(&str, &str)>) -> GitPublishPlan {
    publish_plan(GitPublishPlanRequest {
        root_path: root_path(root),
        new_remote: new_remote.map(|(name, url)| GitNewRemote {
            name: name.into(),
            url: url.into(),
        }),
    })
    .await
    .unwrap()
}

/// `new_url` is the URL typed for a reviewed new remote.
fn request(
    root: &Path,
    plan: &GitPublishPlan,
    remote: &str,
    new_url: Option<&str>,
) -> GitPublishRequest {
    let (push_urls, new_remote_url) = match &plan.new_remote {
        Some(new) if new.name == remote => (new.push_urls.clone(), new_url.map(str::to_owned)),
        _ => (
            plan.remotes
                .iter()
                .find(|candidate| candidate.name == remote)
                .unwrap()
                .push_urls
                .clone(),
            None,
        ),
    };
    GitPublishRequest {
        root_path: root_path(root),
        remote: remote.into(),
        new_remote_url,
        push_urls,
        branch: plan.branch.clone(),
        head: plan.head.clone(),
    }
}

fn assert_local_work_kept(root: &Path) {
    assert_eq!(
        std::fs::read_to_string(root.join("file.txt")).unwrap(),
        "dirty\n"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("untracked.txt")).unwrap(),
        "untracked\n"
    );
}

#[tokio::test]
async fn publish_sets_the_upstream_that_plain_push_lacks() {
    let directory = tempdir().unwrap();
    let root = local_repository(&directory);
    let remote = bare_remote(&directory, "origin.git");
    git(
        &root,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );

    let error = push(&root_path(&root)).await.unwrap_err().to_string();
    assert!(error.contains("no upstream branch"), "{error}");

    let reviewed = plan(&root, None).await;
    assert_eq!(reviewed.branch, "feature");
    assert_eq!(reviewed.head, git(&root, &["rev-parse", "HEAD"]));
    assert_eq!(reviewed.subject, "first");
    assert_eq!(reviewed.remotes.len(), 1);
    assert_eq!(reviewed.remotes[0].push_urls, [remote.to_str().unwrap()]);
    let outcome = publish(request(&root, &reviewed, "origin", None))
        .await
        .unwrap();
    assert!(
        matches!(&outcome, GitPublishOutcome::Published { output } if output.contains("[new branch]")),
        "{outcome:?}"
    );
    assert_eq!(
        git(&root, &["rev-parse", "--abbrev-ref", "@{upstream}"]),
        "origin/feature"
    );
    assert_eq!(git(&remote, &["rev-parse", "feature"]), reviewed.head);
    assert_eq!(
        git(&root, &["rev-list", "--count", "@{upstream}...HEAD"]),
        "0"
    );
    assert_local_work_kept(&root);

    git(&root, &["commit", "-qam", "second"]);
    push(&root_path(&root)).await.unwrap();
    assert_eq!(
        git(&remote, &["rev-parse", "feature"]),
        git(&root, &["rev-parse", "HEAD"])
    );
    fetch(&root_path(&root)).await.unwrap();
    pull(&root_path(&root)).await.unwrap();
}

#[tokio::test]
async fn publish_uses_the_chosen_remote_among_several() {
    let directory = tempdir().unwrap();
    let root = local_repository(&directory);
    let origin = bare_remote(&directory, "origin.git");
    let fork = bare_remote(&directory, "fork.git");
    git(
        &root,
        &["remote", "add", "origin", origin.to_str().unwrap()],
    );
    git(&root, &["remote", "add", "fork", fork.to_str().unwrap()]);

    let reviewed = plan(&root, None).await;
    let names: Vec<_> = reviewed.remotes.iter().map(|r| r.name.as_str()).collect();
    assert_eq!(names, ["fork", "origin"]);
    publish(request(&root, &reviewed, "fork", None))
        .await
        .unwrap();
    assert_eq!(
        git(&root, &["rev-parse", "--abbrev-ref", "@{upstream}"]),
        "fork/feature"
    );
    assert_eq!(git(&fork, &["rev-parse", "feature"]), reviewed.head);
    assert_eq!(git(&origin, &["for-each-ref"]), "");
}

#[tokio::test]
async fn publish_adds_a_reviewed_remote_then_pushes() {
    let directory = tempdir().unwrap();
    let root = local_repository(&directory);
    let remote = bare_remote(&directory, "new.git");
    let url = remote.to_str().unwrap();

    let reviewed = plan(&root, None).await;
    assert!(reviewed.remotes.is_empty());
    let reviewed = plan(&root, Some(("origin", url))).await;
    assert_eq!(reviewed.new_remote.as_ref().unwrap().push_urls, [url]);
    assert_eq!(
        git(&root, &["remote"]),
        "",
        "review must not add the remote"
    );

    let outcome = publish(request(&root, &reviewed, "origin", Some(url)))
        .await
        .unwrap();
    assert!(matches!(outcome, GitPublishOutcome::Published { .. }));
    assert_eq!(git(&root, &["remote", "get-url", "origin"]), url);
    assert_eq!(
        git(&root, &["rev-parse", "--abbrev-ref", "@{upstream}"]),
        "origin/feature"
    );
    assert_local_work_kept(&root);
}

#[tokio::test]
async fn publish_refuses_a_stale_branch_or_head() {
    let directory = tempdir().unwrap();
    let root = local_repository(&directory);
    let remote = bare_remote(&directory, "origin.git");
    git(
        &root,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );

    let reviewed = plan(&root, None).await;
    git(&root, &["commit", "-qam", "after review"]);
    let GitPublishOutcome::Stale { plan: fresh } =
        publish(request(&root, &reviewed, "origin", None))
            .await
            .unwrap()
    else {
        panic!("a new HEAD must refuse the reviewed push");
    };
    assert_eq!(fresh.head, git(&root, &["rev-parse", "HEAD"]));

    git(&root, &["switch", "-qc", "other"]);
    let outcome = publish(request(&root, &fresh, "origin", None))
        .await
        .unwrap();
    assert!(matches!(outcome, GitPublishOutcome::Stale { plan } if plan.branch == "other"));
    assert_eq!(git(&remote, &["for-each-ref"]), "");
}

#[tokio::test]
async fn publish_keeps_non_fast_forward_rejections_and_the_added_remote() {
    let directory = tempdir().unwrap();
    let root = local_repository(&directory);
    let remote = bare_remote(&directory, "origin.git");
    let url = remote.to_str().unwrap();
    let other = directory.path().join("other");
    git(
        directory.path(),
        &["clone", "-q", url, other.to_str().unwrap()],
    );
    git(&other, &["config", "user.email", "test@example.com"]);
    git(&other, &["config", "user.name", "Salp Tests"]);
    git(&other, &["switch", "-qc", "feature"]);
    git(&other, &["commit", "-q", "--allow-empty", "-m", "theirs"]);
    git(&other, &["push", "-q", "origin", "feature"]);
    let theirs = git(&remote, &["rev-parse", "feature"]);

    let reviewed = plan(&root, Some(("origin", url))).await;
    let error = publish(request(&root, &reviewed, "origin", Some(url)))
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("The remote was kept"), "{error}");
    assert!(error.contains("rejected"), "{error}");
    assert_eq!(git(&root, &["remote", "get-url", "origin"]), url);
    assert_eq!(git(&remote, &["rev-parse", "feature"]), theirs);
    assert_local_work_kept(&root);

    // A retry with the same request finds the kept remote instead of adding it twice.
    let error = publish(request(&root, &reviewed, "origin", Some(url)))
        .await
        .unwrap_err()
        .to_string();
    assert!(!error.contains("The remote was kept"), "{error}");
    assert!(error.contains("rejected"), "{error}");
}

#[tokio::test]
async fn publish_plan_applies_url_rewrites() {
    let directory = tempdir().unwrap();
    let root = local_repository(&directory);
    git(
        &root,
        &[
            "config",
            "url.https://git.example.com/.insteadOf",
            "example:",
        ],
    );
    git(
        &root,
        &[
            "config",
            "url.ssh://git@git.example.com/.pushInsteadOf",
            "example:",
        ],
    );
    git(&root, &["remote", "add", "origin", "example:team/pack.git"]);

    let reviewed = plan(&root, Some(("fork", "example:me/pack.git"))).await;
    assert_eq!(
        reviewed.remotes[0].push_urls,
        ["ssh://git@git.example.com/team/pack.git"]
    );
    assert_eq!(
        reviewed.new_remote.unwrap().push_urls,
        ["ssh://git@git.example.com/me/pack.git"]
    );
    git(
        &root,
        &[
            "config",
            "url.https://mirror.example.com/.insteadOf",
            "mirror:",
        ],
    );
    let reviewed = plan(&root, Some(("mirror", "mirror:pack.git"))).await;
    assert_eq!(
        reviewed.new_remote.unwrap().push_urls,
        ["https://mirror.example.com/pack.git"]
    );
}

#[tokio::test]
async fn publish_plan_rejects_invalid_or_duplicate_remotes() {
    let directory = tempdir().unwrap();
    let root = local_repository(&directory);
    git(&root, &["remote", "add", "origin", "/tmp/origin.git"]);
    let review = |name: &'static str, url: &'static str| {
        publish_plan(GitPublishPlanRequest {
            root_path: root_path(&root),
            new_remote: Some(GitNewRemote {
                name: name.into(),
                url: url.into(),
            }),
        })
    };
    assert!(review("origin", "/tmp/other.git").await.is_err());
    assert!(review("bad name", "/tmp/other.git").await.is_err());
    assert!(review("fork", "http://example.com/repo.git").await.is_err());
    // A remote name would resolve to that remote's URL in the review.
    assert!(review("fork", "origin").await.is_err());
}

#[tokio::test]
async fn publish_pushes_a_branch_that_shares_its_name_with_a_tag() {
    let directory = tempdir().unwrap();
    let root = local_repository(&directory);
    let remote = bare_remote(&directory, "with space.git");
    git(
        &root,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    git(&root, &["tag", "feature"]);

    let reviewed = plan(&root, None).await;
    assert_eq!(reviewed.branch, "feature");
    assert_eq!(reviewed.remotes[0].push_urls, [remote.to_str().unwrap()]);
    let outcome = publish(request(&root, &reviewed, "origin", None))
        .await
        .unwrap();
    assert!(matches!(outcome, GitPublishOutcome::Published { .. }));
    assert_eq!(
        git(&remote, &["rev-parse", "refs/heads/feature"]),
        reviewed.head
    );
}

#[test]
fn validates_remote_urls() {
    for url in [
        "https://github.com/owner/repo.git",
        "ssh://git@github.com/owner/repo.git",
        "git@github.com:owner/repo.git",
        "/srv/git/repo.git",
        "./repo.git",
        "../repo.git",
        "C:\\repos\\pack.git",
        "file:///srv/git/repo.git",
    ] {
        assert!(validate_remote_url(url).is_ok(), "{url}");
    }
    for url in [
        "",
        "http://github.com/owner/repo.git",
        "https://",
        "github.com:owner/repo.git",
        "ext::sh -c touch% /tmp/pwned",
        "-uhack",
        "repo.git",
        "https://example.com/\nrepo",
    ] {
        assert!(validate_remote_url(url).is_err(), "{url}");
    }
}

#[tokio::test]
async fn publish_reviews_and_pushes_to_every_push_url() {
    let directory = tempdir().unwrap();
    let root = local_repository(&directory);
    let first = bare_remote(&directory, "first.git");
    let second = bare_remote(&directory, "second.git");
    let (first_url, second_url) = (first.to_str().unwrap(), second.to_str().unwrap());
    git(&root, &["remote", "add", "origin", first_url]);
    git(
        &root,
        &["remote", "set-url", "--add", "--push", "origin", first_url],
    );
    git(
        &root,
        &["remote", "set-url", "--add", "--push", "origin", second_url],
    );

    let reviewed = plan(&root, None).await;
    assert_eq!(reviewed.remotes[0].push_urls, [first_url, second_url]);
    let mut partial = request(&root, &reviewed, "origin", None);
    partial.push_urls.truncate(1);
    let outcome = publish(partial).await.unwrap();
    assert!(matches!(outcome, GitPublishOutcome::Stale { .. }));
    assert_eq!(git(&second, &["for-each-ref"]), "");

    publish(request(&root, &reviewed, "origin", None))
        .await
        .unwrap();
    assert_eq!(git(&first, &["rev-parse", "feature"]), reviewed.head);
    assert_eq!(git(&second, &["rev-parse", "feature"]), reviewed.head);
}
