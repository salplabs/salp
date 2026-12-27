//! Language database owns the shared Bedrock index query interface.
#[salsa::db]
pub trait Db: salp_bedrock::index_queries::IndexDb {}

/// The workspace database (`salp_source::Database`); the language group is
/// a marker trait implemented for it.
pub type SalpDatabase = salp_source::Database;

#[salsa::db]
impl Db for SalpDatabase {}
