use genotype_engine as engine;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = Error)]
    type ErrorObject;
    #[wasm_bindgen(constructor, js_class = Error, catch)]
    fn new(message: &str) -> Result<ErrorObject, JsValue>;

    #[wasm_bindgen(js_name = Object)]
    type PlainObject;
    #[wasm_bindgen(constructor, js_class = Object, catch)]
    fn new() -> Result<PlainObject, JsValue>;

    #[wasm_bindgen(js_name = Array)]
    type Array;
    #[wasm_bindgen(constructor, js_class = Array, catch)]
    fn new() -> Result<Array, JsValue>;
    #[wasm_bindgen(js_namespace = Array, js_name = of, catch)]
    fn diagnostic_pair(primary: &str, secondary: &JsValue) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(js_namespace = Reflect, js_name = set, catch)]
    fn reflect_set(object: &JsValue, key: &JsValue, value: &JsValue) -> Result<bool, JsValue>;
    #[wasm_bindgen(js_namespace = Reflect, js_name = getOwnPropertyDescriptor, catch)]
    fn own_property(object: &JsValue, key: &JsValue) -> Result<JsValue, JsValue>;
}

pub(super) fn binding_error(error: engine::EngineError) -> JsValue {
    let message = error.to_string();
    match decorate_error(&message, error) {
        Ok(exception) => exception,
        Err(secondary) => {
            // Array.of defines own elements. Vec conversion calls uncaught JS push,
            // which can rethrow a setter failure while the reader is still borrowed.
            Array::diagnostic_pair(&message, &secondary)
                .unwrap_or_else(|_| JsValue::from_str(&message))
        }
    }
}

fn decorate_error(message: &str, error: engine::EngineError) -> Result<JsValue, JsValue> {
    let exception = ErrorObject::new(message)?;
    let code = match error {
        engine::EngineError::InvalidOffsets(_) => "InvalidOffsets",
        engine::EngineError::InvalidArgument(_) => "InvalidArgument",
        engine::EngineError::Io { .. } => "Io",
        // Legacy sorter failures do not have a structured I/O source.
        engine::EngineError::SequenceSort(_) => return Ok(exception.into()),
    };
    let payload = PlainObject::new()?;
    set(&payload, "version", &JsValue::from(1u32))?;
    set(&payload, "code", &JsValue::from_str(code))?;
    set(&payload, "message", &JsValue::from_str(message))?;
    if let engine::EngineError::Io { context, source } = error {
        let fields = engine::IoDetails::new(context, &source);
        let details = PlainObject::new()?;
        set(&details, "context", &JsValue::from_str(&fields.context))?;
        set(&details, "kind", &JsValue::from_str(&fields.kind))?;
        let raw_os_code = fields.raw_os_code.map_or(JsValue::NULL, JsValue::from);
        set(&details, "rawOsCode", &raw_os_code)?;
        let sources = Array::new()?;
        for (index, source) in fields.sources.iter().enumerate() {
            set(&sources, &index.to_string(), &JsValue::from_str(source))?;
        }
        set(&details, "sources", &sources)?;
        set(&payload, "details", &details)?;
    }
    set(&exception, "genotypeFailure", &payload)?;
    Ok(exception.into())
}

fn set(object: &JsValue, key: &str, value: &JsValue) -> Result<(), JsValue> {
    let property = JsValue::from_str(key);
    if reflect_set(object, &property, value)? && !own_property(object, &property)?.is_undefined() {
        Ok(())
    } else {
        Err(JsValue::from_str(&format!(
            "could not set binding failure property {key}"
        )))
    }
}
