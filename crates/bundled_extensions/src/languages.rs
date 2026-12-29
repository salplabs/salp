use std::sync::{Arc, LazyLock};

use salp_extension_host::{ExtensionModule, Language, LanguageDefinition};

const IMPLEMENTATIONS: &[(&str, &(dyn Language + Sync))] =
    &[(salp_extension_yaml::ID, &salp_extension_yaml::LANGUAGE)];

/// The bundled languages, linked into Salp.
pub fn languages() -> &'static [Arc<LanguageDefinition>] {
    static LANGUAGES: LazyLock<Vec<Arc<LanguageDefinition>>> = LazyLock::new(|| {
        super::language_contributions()
            .iter()
            .filter(|(_, contribution)| contribution.path.is_some())
            .map(|(extension, contribution)| {
                Arc::new(LanguageDefinition {
                    extension: extension.clone(),
                    contribution: contribution.clone(),
                    module: ExtensionModule::linked(
                        IMPLEMENTATIONS
                            .iter()
                            .find(|(id, _)| id == extension)
                            .expect("bundled language implementation")
                            .1,
                    ),
                })
            })
            .collect()
    });
    &LANGUAGES
}

/// The bundled language for an LSP language id, or else for a path.
pub fn language_for(path: &str, language_id: &str) -> Option<&'static Arc<LanguageDefinition>> {
    let languages = languages();
    languages
        .iter()
        .find(|language| language.contribution.id.eq_ignore_ascii_case(language_id))
        .or_else(|| {
            languages
                .iter()
                .find(|language| language.contribution.matches(path))
        })
}
