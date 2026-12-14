use genotype_engine as engine;
use napi::bindgen_prelude::*;
use napi::sys;

/// Only the migrated operations use the versioned exception transport.
pub(super) fn binding_error(env: Env, error: engine::EngineError) -> napi::Error {
    let message = error.to_string();
    match decorate_error(&env, &message, error) {
        Ok(exception) => napi::Error::from_unknown_without_coercion(exception),
        Err(secondary) => construction_error(env, &message, &secondary),
    }
}

fn decorate_error<'env>(
    env: &'env Env,
    message: &str,
    error: engine::EngineError,
) -> napi::Result<Unknown<'env>> {
    let code = match error {
        engine::EngineError::InvalidOffsets(_) => "InvalidOffsets",
        engine::EngineError::InvalidArgument(_) => "InvalidArgument",
        engine::EngineError::Io { .. } => "Io",
        // Legacy sorter failures do not have a structured I/O source.
        engine::EngineError::SequenceSort(_) => {
            return env
                .create_error(napi::Error::from_reason(message))?
                .into_unknown(env);
        }
    };
    let mut exception = env.create_error(napi::Error::from_reason(message))?;
    let mut payload = Object::new(env)?;
    set(&mut payload, "version", 1u32)?;
    set(&mut payload, "code", code)?;
    set(&mut payload, "message", message)?;
    if let engine::EngineError::Io { context, source } = error {
        let fields = engine::IoDetails::new(context, &source);
        let mut details = Object::new(env)?;
        set(&mut details, "context", fields.context)?;
        set(&mut details, "kind", fields.kind)?;
        set(&mut details, "rawOsCode", fields.raw_os_code)?;
        let mut sources = env.create_array(0)?;
        for (index, source) in fields.sources.into_iter().enumerate() {
            // Define own elements so inherited setters cannot silently drop a source.
            sources.define_properties(&[Property::new()
                .with_name(env, index.to_string())?
                .with_napi_value(env, source)?])?;
        }
        set(&mut details, "sources", sources)?;
        set(&mut payload, "details", details)?;
    }
    set(&mut exception, "genotypeFailure", payload)?;
    exception.into_unknown(env)
}

fn set<T: ToNapiValue>(object: &mut Object<'_>, key: &str, value: T) -> napi::Result<()> {
    object.set_named_property(key, value)?;
    // Node-API can report success even when an inherited setter swallows the assignment.
    if !object.has_own_property(key)? {
        return Err(napi::Error::from_reason(format!(
            "could not set binding failure property {key}"
        )));
    }
    Ok(())
}

fn construction_error(env: Env, primary: &str, secondary: &napi::Error) -> napi::Error {
    // Capture and clear a JS setter's exception before constructing the fallback.
    let thrown = take_pending_exception(&env);
    let fallback = || {
        napi::Error::from_reason(format!(
            "{primary}; constructing genotypeFailure failed: {secondary}"
        ))
    };
    let result = (|| {
        let mut exception = env.create_error(fallback())?;
        if let Some(thrown) = thrown {
            // Use an own data property; another JS setter can fail for `cause`.
            exception.define_properties(&[Property::new()
                .with_name(&env, "cause")?
                .with_value(&thrown)])?;
        }
        exception.into_unknown(&env)
    })();
    match result {
        Ok(exception) => napi::Error::from_unknown_without_coercion(exception),
        Err(_) => fallback(),
    }
}

fn take_pending_exception(env: &Env) -> Option<Unknown<'_>> {
    let mut pending = false;
    let mut thrown = std::ptr::null_mut();
    // SAFETY: the callback's Env is live on this thread. Node-API writes `thrown`
    // when there is a pending exception and the clear operation succeeds.
    unsafe {
        if sys::napi_is_exception_pending(env.raw(), &raw mut pending) != sys::Status::napi_ok
            || !pending
            || sys::napi_get_and_clear_last_exception(env.raw(), &raw mut thrown)
                != sys::Status::napi_ok
        {
            return None;
        }
        Some(Unknown::from_raw_unchecked(env.raw(), thrown))
    }
}
