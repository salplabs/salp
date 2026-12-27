//! Database for retained pure build stages. Publication stays outside queries.
#[salsa::db]
pub trait Db: salsa::Database {}

/// The workspace database (`salp_source::Database`); the build group is a
/// marker trait implemented for it.
pub type SalpDatabase = salp_source::Database;

#[salsa::db]
impl Db for SalpDatabase {}
