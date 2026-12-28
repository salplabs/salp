//! Hover and signature help.

use lsp_types::{Hover, HoverParams, SignatureHelp, SignatureHelpParams};

use crate::analysis::Analysis;
use crate::features::features;

impl Analysis {
    pub fn hover(&self, params: HoverParams) -> Option<Hover> {
        let position = params.text_document_position_params;
        let document = self.document(position.text_document.uri.as_str())?;
        crate::ignore_hover::ignore_hover(self, document, position.position)
            .or_else(|| features(document.language).hover(self, document, position.position))
    }

    pub fn signature_help(&self, params: SignatureHelpParams) -> Option<SignatureHelp> {
        let position = params.text_document_position_params;
        let document = self.document(position.text_document.uri.as_str())?;
        features(document.language).signature_help(self, document, position.position)
    }
}
