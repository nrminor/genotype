use genotype_engine::EngineError;
use napi::{bindgen_prelude::*, sys, Status};

#[path = "../../shared/failure.rs"]
mod failure;

pub(crate) use failure::{closed_fastq_writer, finished_fasta_writer};
use failure::{Failure, Kind, VERSION};

pub(crate) fn engine_error(env: Env, error: EngineError) -> napi::Error {
    let failure = Failure::from(error);
    match decorate_error(&env, &failure) {
        Ok(exception) => napi::Error::from_unknown_without_coercion(exception),
        Err(secondary) => construction_error(env, &failure.message, &secondary),
    }
}

pub(crate) fn input_error(env: Env, error: napi::Error) -> napi::Error {
    match error.status {
        Status::InvalidArg
        | Status::StringExpected
        | Status::NumberExpected
        | Status::BooleanExpected
        | Status::ObjectExpected => engine_error(env, EngineError::InvalidArgument(error.reason)),
        // In particular, preserve an exception thrown by a JS getter.
        _ => error,
    }
}

pub(crate) fn options_from_js<T: FromNapiValue>(env: Env, raw: Unknown<'_>) -> napi::Result<T> {
    // Reading fields from null or undefined would leave a pending host exception.
    if raw.get_type()? != ValueType::Object {
        return Err(engine_error(
            env,
            EngineError::InvalidArgument("expected an options object".into()),
        ));
    }
    T::from_unknown(raw).map_err(|error| input_error(env, error))
}

fn decorate_error<'env>(env: &'env Env, failure: &Failure) -> napi::Result<Unknown<'env>> {
    let mut exception = env.create_error(napi::Error::from_reason(&failure.message))?;
    let Some(code) = failure.kind.code() else {
        return exception.into_unknown(env);
    };
    let mut payload = Object::new(env)?;
    set(&mut payload, "version", VERSION)?;
    set(&mut payload, "code", code)?;
    set(&mut payload, "message", failure.message.as_str())?;

    if let Kind::Io(fields) = &failure.kind {
        let mut details = Object::new(env)?;
        set(&mut details, "context", fields.context.as_str())?;
        set(&mut details, "kind", fields.kind.as_str())?;
        set(&mut details, "rawOsCode", fields.raw_os_code)?;

        let mut sources = env.create_array(0)?;
        for (index, source) in fields.sources.iter().enumerate() {
            // Define own elements so inherited setters cannot silently drop a source.
            sources.define_properties(&[Property::new()
                .with_name(env, index.to_string())?
                .with_napi_value(env, source.as_str())?])?;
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
