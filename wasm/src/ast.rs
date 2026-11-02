//! A tree of an AST value for the AST panel.
//!
//! recursa has no reflection API, and its `TotalVisitor` sees nodes but not field names,
//! `Option`s, lists or primitive values. So the tree comes from the AST's pretty `Debug` output,
//! which has all of them.
//!
//! The `Debug` output has no locations. recursa's explorer tree has a span on each node, and it
//! has the same shape, so [`Node::attach_spans`] walks the two trees together and copies the
//! spans.

use recursa::ElementRole;
use recursa::explorer::{Element, Node as Occurrence};
use serde::Serialize;

/// One value of the AST.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Node {
    /// `Name { field: value, .. }`, or a tuple `Name(a, b)` with the fields `0`, `1`, ...
    Struct {
        name: String,
        fields: Vec<Field>,
        #[serde(skip_serializing_if = "Option::is_none")]
        span: Option<Span>,
    },
    /// `Name(value)` or a bare `Name`: an enum variant, or a newtype or unit struct.
    Enum {
        variant: Variant,
        #[serde(skip_serializing_if = "Option::is_none")]
        span: Option<Span>,
    },
    /// `None` or `Some(value)`.
    Option {
        value: Option<Box<Node>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        span: Option<Span>,
    },
    /// `[a, b, ..]`.
    List {
        items: Vec<Node>,
        #[serde(skip_serializing_if = "Option::is_none")]
        span: Option<Span>,
    },
    /// A string, a number, a bool or other text.
    Primitive {
        value: Primitive,
        #[serde(skip_serializing_if = "Option::is_none")]
        span: Option<Span>,
    },
}

/// The location of a node in the editor text: `[start, end]`, in UTF-16 code units. A node that
/// the explorer tree does not have, or a value that is absent, has no span.
pub type Span = [usize; 2];

#[derive(Debug, PartialEq, Serialize)]
pub struct Field {
    pub name: String,
    #[serde(rename = "type")]
    pub _type: Node,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Variant {
    pub name: String,
    /// The value in the variant. `None` for a unit variant.
    #[serde(rename = "type")]
    pub _type: Option<Box<Node>>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum Primitive {
    String(String),
    Bool(bool),
    Number(String),
    Other(String),
}

impl Node {
    /// Parses the output of `{:#?}`. Text that is not in the `Debug` form becomes
    /// [`Primitive::Other`].
    pub fn from_debug(text: &str) -> Node {
        let mut parser = Parser { s: text, i: 0 };
        parser.value().tidy()
    }

    fn structure(name: String, fields: Vec<Field>) -> Node {
        Node::Struct {
            name,
            fields,
            span: None,
        }
    }

    fn variant(name: String, value: Option<Box<Node>>) -> Node {
        Node::Enum {
            variant: Variant { name, _type: value },
            span: None,
        }
    }

    fn option(value: Option<Box<Node>>) -> Node {
        Node::Option { value, span: None }
    }

    fn list(items: Vec<Node>) -> Node {
        Node::List { items, span: None }
    }

    fn primitive(value: Primitive) -> Node {
        Node::Primitive { value, span: None }
    }

    fn span_mut(&mut self) -> &mut Option<Span> {
        match self {
            Node::Struct { span, .. }
            | Node::Enum { span, .. }
            | Node::Option { span, .. }
            | Node::List { span, .. }
            | Node::Primitive { span, .. } => span,
        }
    }

    /// Copies the spans of `occurrence`, the explorer tree of the same statement, to this tree.
    /// `at` changes a byte offset of the explorer's source to an editor offset.
    ///
    /// The two trees have the same shape, with these differences:
    ///
    /// - the explorer has an element for each keyword and punctuation token, which `Debug` does
    ///   not show;
    /// - a tuple field is the element `<variant>_field_<N>` in the explorer and `N` in `Debug`;
    /// - in the explorer, a variant's value is the child of an element of the enum node.
    ///
    /// Where the trees do not agree, the nodes below keep no span. The tree is still correct.
    pub fn attach_spans(&mut self, occurrence: Occurrence<'_>, at: &dyn Fn(usize) -> usize) {
        *self.span_mut() = occurrence.span().map(|s| editor_span(s, at));
        let elements: Vec<Element<'_>> = occurrence
            .elements()
            .filter(|e| e.schema().role() == ElementRole::SemanticField)
            .collect();
        match self {
            // A content token has no elements: its span is the span of its text.
            Node::Struct { name, .. } if name == "Token" => {}
            Node::Struct { fields, .. } => {
                for field in fields.iter_mut() {
                    let element = elements
                        .iter()
                        .find(|e| e.schema().name() == field.name)
                        .or_else(|| field.name.parse().ok().and_then(|n: usize| elements.get(n)));
                    if let Some(element) = element {
                        field._type.attach_element(*element, at);
                    }
                }
            }
            Node::Enum { variant, .. } => {
                if let (Some(value), [element]) = (variant._type.as_deref_mut(), &elements[..]) {
                    value.attach_element(*element, at);
                }
            }
            Node::Option { .. } | Node::List { .. } | Node::Primitive { .. } => {}
        }
    }

    /// Copies the spans of the value of one explorer element: a node, `Option` or list.
    fn attach_element(&mut self, element: Element<'_>, at: &dyn Fn(usize) -> usize) {
        *self.span_mut() = element.span().map(|s| editor_span(s, at));
        match self {
            Node::Option {
                value: Some(value), ..
            } => value.attach_element(element, at),
            Node::List { items, .. } => {
                for (item, child) in items.iter_mut().zip(element.children()) {
                    item.attach_spans(child, at);
                }
            }
            Node::Option { value: None, .. } | Node::Primitive { .. } => {}
            Node::Struct { .. } | Node::Enum { .. } => {
                if let Some(child) = element.children().next() {
                    self.attach_spans(child, at);
                }
            }
        }
    }

    /// Replaces recursa's storage types with what they mean:
    ///
    /// - a content token, `__RecursaContentTokenN { text: ContentText("d"), kind: ColIdText }`,
    ///   becomes `Token { text: "d", kind: ColIdText }`;
    /// - an arena list, `ArenaVec { values: [..] }` or `ArenaVec1 { .. }`, becomes the list.
    fn tidy(self) -> Node {
        match self {
            Node::Struct { name, fields, .. } if name.starts_with("__RecursaContentToken") => {
                let fields = fields
                    .into_iter()
                    .map(|f| Field {
                        _type: match f._type {
                            Node::Enum { variant, .. } if variant.name == "ContentText" => variant
                                ._type
                                .map_or(Node::primitive(Primitive::Other(String::new())), |t| *t),
                            other => other.tidy(),
                        },
                        name: f.name,
                    })
                    .collect();
                Node::structure("Token".to_owned(), fields)
            }
            Node::Struct {
                name, mut fields, ..
            } if name.starts_with("ArenaVec")
                && fields.len() == 1
                && fields[0].name == "values" =>
            {
                fields
                    .pop()
                    .map_or(Node::list(Vec::new()), |f| f._type.tidy())
            }
            Node::Struct { name, fields, .. } => Node::structure(
                name,
                fields
                    .into_iter()
                    .map(|f| Field {
                        name: f.name,
                        _type: f._type.tidy(),
                    })
                    .collect(),
            ),
            Node::Enum { variant, .. } => {
                Node::variant(variant.name, variant._type.map(|t| Box::new(t.tidy())))
            }
            Node::Option { value, .. } => Node::option(value.map(|v| Box::new(v.tidy()))),
            Node::List { items, .. } => Node::list(items.into_iter().map(Node::tidy).collect()),
            primitive @ Node::Primitive { .. } => primitive,
        }
    }
}

/// Changes a byte span of the explorer's source to a span in the editor.
fn editor_span(span: recursa::Span, at: &dyn Fn(usize) -> usize) -> Span {
    let range = span.range();
    [at(range.start), at(range.end)]
}

struct Parser<'a> {
    s: &'a str,
    i: usize,
}

impl Parser<'_> {
    fn rest(&self) -> &str {
        &self.s[self.i..]
    }

    fn skip_ws(&mut self) {
        let trimmed = self.rest().trim_start();
        self.i = self.s.len() - trimmed.len();
    }

    fn eat(&mut self, c: char) -> bool {
        self.skip_ws();
        if self.rest().starts_with(c) {
            self.i += c.len_utf8();
            true
        } else {
            false
        }
    }

    fn value(&mut self) -> Node {
        self.skip_ws();
        let Some(c) = self.rest().chars().next() else {
            return Node::primitive(Primitive::Other(String::new()));
        };
        if c == '[' {
            self.i += 1;
            return Node::list(self.values(']'));
        }
        if c == '"' || c == '\'' {
            return Node::primitive(Primitive::String(self.quoted(c)));
        }
        if c.is_ascii_digit() || c == '-' {
            let end = self
                .rest()
                .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')))
                .unwrap_or(self.rest().len());
            let number = self.rest()[..end].to_owned();
            self.i += end;
            return Node::primitive(Primitive::Number(number));
        }
        let name = self.name();
        if name.is_empty() {
            // Text that the parser does not know: keep it to the end of the line.
            let end = self
                .rest()
                .find(['\n', ','])
                .unwrap_or(self.rest().len())
                .max(1);
            let other = self.rest()[..end].trim().to_owned();
            self.i += end;
            return Node::primitive(Primitive::Other(other));
        }
        match name.as_str() {
            "true" => return Node::primitive(Primitive::Bool(true)),
            "false" => return Node::primitive(Primitive::Bool(false)),
            "None" => return Node::option(None),
            _ => {}
        }
        self.skip_ws();
        if self.eat('{') {
            let mut fields = Vec::new();
            loop {
                if self.eat('}') {
                    break;
                }
                let field = self.name();
                if field.is_empty() || !self.eat(':') {
                    // `..` of a non-exhaustive Debug, or text the parser does not know.
                    self.skip_to_close('}');
                    break;
                }
                fields.push(Field {
                    name: field,
                    _type: self.value(),
                });
                self.eat(',');
            }
            return Node::structure(name, fields);
        }
        if self.eat('(') {
            let mut values = self.values(')');
            if name == "Some" && values.len() == 1 {
                return Node::option(values.pop().map(Box::new));
            }
            if values.len() == 1 {
                return Node::variant(name, values.pop().map(Box::new));
            }
            let fields = values
                .into_iter()
                .enumerate()
                .map(|(i, v)| Field {
                    name: i.to_string(),
                    _type: v,
                })
                .collect();
            return Node::structure(name, fields);
        }
        Node::variant(name, None)
    }

    fn values(&mut self, close: char) -> Vec<Node> {
        let mut values = Vec::new();
        loop {
            if self.eat(close) || self.rest().is_empty() {
                return values;
            }
            let before = self.i;
            values.push(self.value());
            self.eat(',');
            if self.i == before {
                self.i += self.rest().chars().next().map_or(0, char::len_utf8);
            }
        }
    }

    /// A Rust path with generics, for example `Handle<Relation>` or `ast::Statement`.
    fn name(&mut self) -> String {
        self.skip_ws();
        let mut depth = 0usize;
        let mut end = 0;
        let rest = self.rest();
        for (at, c) in rest.char_indices() {
            if at < end {
                continue;
            }
            match c {
                '<' => depth += 1,
                '>' if depth > 0 => depth -= 1,
                // A path separator. A single `:` ends a field name.
                ':' if rest[at..].starts_with("::") => {
                    end = at + 2;
                    continue;
                }
                c if c.is_alphanumeric() || c == '_' => {}
                ' ' | ',' | ':' if depth > 0 => {}
                _ => break,
            }
            end = at + c.len_utf8();
        }
        let name = self.rest()[..end].to_owned();
        self.i += end;
        name
    }

    fn quoted(&mut self, quote: char) -> String {
        let mut out = String::new();
        let mut chars = self.rest().char_indices().skip(1);
        let mut end = self.rest().len();
        while let Some((at, c)) = chars.next() {
            match c {
                '\\' => {
                    if let Some((_, e)) = chars.next() {
                        out.push(match e {
                            'n' => '\n',
                            't' => '\t',
                            'r' => '\r',
                            other => other,
                        });
                    }
                }
                c if c == quote => {
                    end = at + 1;
                    break;
                }
                c => out.push(c),
            }
        }
        self.i += end;
        out
    }

    fn skip_to_close(&mut self, close: char) {
        let end = self
            .rest()
            .find(close)
            .map_or(self.rest().len(), |at| at + 1);
        self.i += end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_structs_enums_options_lists_and_primitives() {
        let tree = Node::from_debug(
            "Select {\n    distinct: false,\n    limit: Some(\n        Int(\n            10,\n        ),\n    ),\n    items: [\n        Star,\n        Name(\n            \"a\\\"b\",\n        ),\n    ],\n    into: None,\n}",
        );
        let Node::Struct { name, fields, .. } = tree else {
            panic!("{tree:?}")
        };
        assert_eq!(name, "Select");
        assert_eq!(fields.len(), 4);
        assert_eq!(fields[0]._type, Node::primitive(Primitive::Bool(false)));
        assert!(matches!(
            &fields[1]._type,
            Node::Option { value: Some(_), .. }
        ));
        let Node::List { items, .. } = &fields[2]._type else {
            panic!()
        };
        assert_eq!(items.len(), 2);
        assert_eq!(fields[3]._type, Node::option(None));
    }
}

#[cfg(test)]
mod real {
    #[test]
    fn a_real_statement_has_no_other_text() {
        let document = pgtk_sql::document::parse_sql_recovering(
            "SELECT d.name, count(*) FROM departments d WHERE d.id = 1 AND d.name <> 'x' GROUP BY 1",
        )
        .unwrap();
        let text = format!("{:#?}", document.statements()[0]);
        let tree = serde_json::to_string(&super::Node::from_debug(&text)).unwrap();
        assert!(!tree.contains("\"other\""), "{tree}");
        assert!(!tree.contains("__Recursa"), "{tree}");
        assert!(!tree.contains("ArenaVec"), "{tree}");
        assert!(tree.contains(r#"{"kind":"struct","name":"Token","fields":[{"name":"text","type":{"kind":"primitive","value":{"kind":"string","value":"d"}}}"#), "{tree}");
    }

    /// Each token gets a span, and the span selects the text of the token. If the two trees do
    /// not agree, the tokens below that point have no span.
    #[test]
    fn each_token_gets_the_span_of_its_text() {
        use super::{Node, Primitive};
        use pgtk_sql::ast::Statement;

        fn tokens<'a>(node: &'a Node, out: &mut Vec<&'a Node>) {
            match node {
                Node::Struct { name, .. } if name == "Token" => out.push(node),
                Node::Struct { fields, .. } => fields.iter().for_each(|f| tokens(&f._type, out)),
                Node::Enum { variant, .. } => variant._type.iter().for_each(|v| tokens(v, out)),
                Node::Option { value, .. } => value.iter().for_each(|v| tokens(v, out)),
                Node::List { items, .. } => items.iter().for_each(|v| tokens(v, out)),
                Node::Primitive { .. } => {}
            }
        }

        for sql in [
            "SELECT d.name, count(*) AS n FROM departments d JOIN employees e ON e.dept = d.id \
             WHERE d.id = 1 AND d.name <> 'é' GROUP BY 1 HAVING count(*) > 2 ORDER BY 2 DESC LIMIT 5",
            "INSERT INTO t (a, b) VALUES (1, 'x'), (2, 'y') RETURNING a",
            "UPDATE t SET a = a + 1 WHERE b IN (SELECT b FROM u)",
            "CREATE TABLE t (id int PRIMARY KEY, name text NOT NULL DEFAULT 'n')",
            "WITH x AS (SELECT 1 AS a) SELECT a FROM x UNION ALL SELECT 2",
            "SELECT CASE WHEN a > 1 THEN 'big' ELSE 'small' END, a::text, b[1] FROM t",
        ] {
            let document = pgtk_sql::document::parse_sql_recovering(sql).unwrap();
            let mut tree = Node::from_debug(&format!("{:#?}", document.statements()[0]));
            let explorer = Statement::explorer().parse(sql).unwrap();
            tree.attach_spans(explorer.root(), &|byte| byte);
            let mut found = Vec::new();
            tokens(&tree, &mut found);
            assert!(!found.is_empty(), "{sql}");
            for token in found {
                let Node::Struct { fields, span, .. } = token else {
                    unreachable!()
                };
                let Node::Primitive {
                    value: Primitive::String(text),
                    ..
                } = &fields[0]._type
                else {
                    panic!("{token:?}")
                };
                let [start, end] = span.unwrap_or_else(|| panic!("no span for {text:?} in {sql}"));
                assert_eq!(&sql[start..end], text, "{sql}");
            }
        }
    }
}
